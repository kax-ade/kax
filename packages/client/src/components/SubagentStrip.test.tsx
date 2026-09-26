import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { SubagentStrip } from "./SubagentStrip.js";
import { AgentBoard } from "./transcript/AgentBoard.js";

/** The strip reaches nothing on the controller; a stub keeps the provider honest. */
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

/** The parent's transcript: agent `aaa` still running, agent `bbb` finished. */
const EVENTS: SessionEventMsg[] = [
  evt(1, "user_message", { text: "fan out" }),
  evt(2, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "Refactor the tests" } }),
  evt(3, "tool_call", { toolCallId: "toolu_b", name: "Agent", input: { description: "Write the migration" } }),
  evt(4, "tool_result", { toolCallId: "toolu_b", output: "done", agentId: "bbb" }),
];

function mount(sessions: SessionSummary[], sessionId: string, events: SessionEventMsg[] = EVENTS, onOpen = vi.fn()) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions });
  render(
    <AppProvider value={{ store, controller }}>
      <SubagentStrip sessionId={sessionId} events={events} onOpen={onOpen} />
    </AppProvider>,
  );
  return onOpen;
}

describe("SubagentStrip", () => {
  /**
   * "Running" is the parent's account - whether its spawn call has returned - not the child's
   * summary, which no probe can speak for. `agent-aaa` is named by the child's own `parentToolCallId`
   * (the SDK-mode join); `agent-bbb` by the result's `agentId`, and it has returned.
   */
  it("lists the children whose spawn has not returned, and not the finished ones", () => {
    mount([
      summary("s-parent"),
      summary("agent-aaa", { parentSessionId: "s-parent", parentToolCallId: "toolu_a", name: "Refactor the tests" }),
      summary("agent-bbb", { parentSessionId: "s-parent", name: "Write the migration" }),
      summary("s-other", { name: "Somebody else's" }),
    ], "s-parent");

    const rows = screen.getAllByTestId("subagent-row");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["agent-aaa"]);
    expect(screen.getByText("Refactor the tests")).toBeDefined();
    expect(screen.queryByText("Write the migration")).toBeNull();
    expect(screen.getByText("1 subagent running")).toBeDefined();
  });

  it("cuts a very long child title in the row's native tooltip, and leaves a short one whole (#976)", () => {
    const long = "Refactor the tests ".repeat(120);
    mount([summary("s-parent"), summary("agent-aaa", { parentSessionId: "s-parent", parentToolCallId: "toolu_a", name: long })], "s-parent");
    const tooltip = screen.getByTestId("subagent-row").getAttribute("title")!;
    expect(Array.from(tooltip).length).toBeLessThanOrEqual(200);
    expect(tooltip.endsWith("…")).toBe(true);
  });

  it("keeps a short child title's native tooltip whole", () => {
    mount([summary("s-parent"), summary("agent-aaa", { parentSessionId: "s-parent", parentToolCallId: "toolu_a", name: "Refactor the tests" })], "s-parent");
    expect(screen.getByTestId("subagent-row").getAttribute("title")).toContain("Refactor the tests");
    expect(screen.getByTestId("subagent-row").getAttribute("title")!.endsWith("…")).toBe(false);
  });

  it("opens a child on click, through the injected seam", () => {
    const onOpen = mount([summary("s-parent"), summary("agent-aaa", { parentSessionId: "s-parent", parentToolCallId: "toolu_a" })], "s-parent");

    fireEvent.click(screen.getByTestId("subagent-row"));

    expect(onOpen).toHaveBeenCalledWith("agent-aaa");
  });

  it("is absent when nothing is running, and offers nothing to start", () => {
    // A child the transcript does not account for is not running, whatever its summary says.
    mount([summary("s-parent"), summary("agent-old", { parentSessionId: "s-parent", status: "running", state: "alive" })], "s-parent", []);

    expect(screen.queryByTestId("subagent-strip")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows inside a child's own pane, because a subagent of a subagent is real", () => {
    const grandchildEvents = [evt(1, "tool_call", { toolCallId: "toolu_g", name: "Agent", input: { description: "Grandchild" } })];
    mount([
      summary("s-parent"),
      summary("agent-aaa", { parentSessionId: "s-parent" }),
      summary("agent-a1", { parentSessionId: "agent-aaa", parentToolCallId: "toolu_g", name: "Grandchild" }),
    ], "agent-aaa", grandchildEvents);

    expect(screen.getByTestId("subagent-row").getAttribute("data-session-id")).toBe("agent-a1");
  });

  /** A running background shell is running work too, and opens beside the chat like a child. */
  it("lists a running shell, opens it through its own seam, and drops it once it has reported back", () => {
    const shellEvents: SessionEventMsg[] = [
      evt(1, "tool_call", { toolCallId: "toolu_s", name: "Bash", input: { command: "cargo test", description: "Run the Rust suite", run_in_background: true } }),
      evt(2, "tool_result", { toolCallId: "toolu_s", output: "Command running in background with ID: bn0zrmlgx.", backgroundTaskId: "bn0zrmlgx" }),
    ];
    const onOpenShell = vi.fn();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s-parent")] });
    const view = render(
      <AppProvider value={{ store, controller }}>
        <SubagentStrip sessionId="s-parent" events={shellEvents} onOpenShell={onOpenShell} />
      </AppProvider>,
    );
    expect(screen.getByText("1 shell running")).toBeDefined();
    const row = screen.getByTestId("shell-row");
    expect(row.getAttribute("data-task-id")).toBe("bn0zrmlgx");
    fireEvent.click(row);
    expect(onOpenShell).toHaveBeenCalledWith("s-parent", "bn0zrmlgx");

    view.rerender(
      <AppProvider value={{ store, controller }}>
        <SubagentStrip
          sessionId="s-parent"
          events={[...shellEvents, evt(3, "status", { phase: "task_notification", detail: "…", task: { taskId: "bn0zrmlgx", toolUseId: "toolu_s", status: "completed", summary: "completed (exit code 0)" } })]}
          onOpenShell={onOpenShell}
        />
      </AppProvider>,
    );
    expect(screen.queryByTestId("subagent-strip")).toBeNull();
  });

  /**
   * The pair, as `SessionPanel` stacks them, in a **subagent's** own pane - where the two hazards of
   * a disjoint board and strip meet. Every running row is the strip's now, so a surface that dropped
   * out here would take the running work off the screen entirely rather than merely repeat it; and a
   * pane one level down is exactly where such a suppression would be tempting. Each row exactly
   * once, both directions checked at the same time.
   */
  it("shows each row on exactly one of the two surfaces, inside a child's pane as well", () => {
    const events: SessionEventMsg[] = [
      evt(1, "tool_call", { toolCallId: "toolu_g", name: "Agent", input: { description: "Grandchild running" } }),
      evt(2, "tool_result", { toolCallId: "toolu_g", output: "launched", agentId: "g1", async: true }),
      evt(3, "tool_call", { toolCallId: "toolu_h", name: "Agent", input: { description: "Grandchild finished" } }),
      evt(4, "tool_result", { toolCallId: "toolu_h", output: "done", agentId: "h1" }),
      evt(5, "tool_call", { toolCallId: "toolu_s", name: "Bash", input: { command: "cargo test", description: "Run the Rust suite", run_in_background: true } }),
      evt(6, "tool_result", { toolCallId: "toolu_s", output: "running in background", backgroundTaskId: "bn0zrmlgx" }),
    ];
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        summary("s-parent"),
        summary("agent-aaa", { parentSessionId: "s-parent" }),
        summary("agent-g1", { parentSessionId: "agent-aaa", name: "Grandchild running" }),
        summary("agent-h1", { parentSessionId: "agent-aaa", name: "Grandchild finished" }),
      ],
    });
    render(
      <AppProvider value={{ store, controller }}>
        <AgentBoard sessionId="agent-aaa" events={events} />
        <SubagentStrip sessionId="agent-aaa" events={events} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByTestId("agent-board").querySelector("button")!);

    // Nothing twice, and nothing missing: the running pair is the strip's, the ended one the board's.
    expect(screen.getAllByText("Grandchild running")).toHaveLength(1);
    expect(screen.getAllByText("Run the Rust suite")).toHaveLength(1);
    expect(screen.getAllByText("Grandchild finished")).toHaveLength(1);
    const strip = screen.getByTestId("subagent-strip");
    expect(strip.textContent).toContain("Grandchild running");
    expect(strip.textContent).toContain("Run the Rust suite");
    expect(screen.getByTestId("agent-board").textContent).toContain("Grandchild finished");
  });
});
