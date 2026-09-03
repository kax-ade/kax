import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { SubagentStrip } from "./SubagentStrip.js";

/** The strip reaches nothing on the controller; a stub keeps the provider honest. */
const controller = {} as unknown as Controller;

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-02T10:00:00Z", lastSeq: -1, state: "alive", ...extra,
  };
}

function mount(sessions: SessionSummary[], sessionId: string, onOpen = vi.fn()) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions });
  render(
    <AppProvider value={{ store, controller }}>
      <SubagentStrip sessionId={sessionId} onOpen={onOpen} />
    </AppProvider>,
  );
  return onOpen;
}

describe("SubagentStrip", () => {
  it("lists the running children and not the finished ones", () => {
    mount([
      summary("s-parent"),
      summary("agent-a", { parentSessionId: "s-parent", name: "Refactor the tests", state: "dead" }),
      summary("agent-b", { parentSessionId: "s-parent", name: "Write the migration", status: "ended", state: "dead" }),
      summary("s-other", { name: "Somebody else's" }),
    ], "s-parent");

    const rows = screen.getAllByTestId("subagent-row");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["agent-a"]);
    expect(screen.getByText("Refactor the tests")).toBeDefined();
    expect(screen.queryByText("Write the migration")).toBeNull();
    expect(screen.getByText("1 subagent running")).toBeDefined();
  });

  it("opens a child on click, through the injected seam", () => {
    const onOpen = mount([summary("s-parent"), summary("agent-a", { parentSessionId: "s-parent" })], "s-parent");

    fireEvent.click(screen.getByTestId("subagent-row"));

    expect(onOpen).toHaveBeenCalledWith("agent-a");
  });

  it("is absent when nothing is running, and offers nothing to start", () => {
    mount([summary("s-parent"), summary("agent-b", { parentSessionId: "s-parent", status: "ended", state: "dead" })], "s-parent");

    expect(screen.queryByTestId("subagent-strip")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows inside a child's own pane, because a subagent of a subagent is real", () => {
    mount([
      summary("s-parent"),
      summary("agent-a", { parentSessionId: "s-parent" }),
      summary("agent-a1", { parentSessionId: "agent-a", name: "Grandchild" }),
    ], "agent-a");

    expect(screen.getByTestId("subagent-row").getAttribute("data-session-id")).toBe("agent-a1");
  });
});
