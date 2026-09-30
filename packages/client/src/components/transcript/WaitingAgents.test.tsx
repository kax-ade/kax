import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { WaitingAgents } from "./WaitingAgents.js";

/** The "Waiting for N background agents" row: what it says, what it lists, and what it opens. */

const SESSION = "s-parent";

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-10-01T10:00:00Z", lastSeq: -1, state: "alive", ...extra,
  };
}

function evt(seq: number, data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts: `2026-10-01T10:00:0${seq}Z`, event: { kind: "subagent", data } };
}

function mount(reports: unknown[], sessions: SessionSummary[] = [summary(SESSION)]) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions });
  const controller = { stopSubagent: vi.fn() } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <WaitingAgents sessionId={SESSION} events={reports.map((report, index) => evt(index + 1, report))} canStop />
    </AppProvider>,
  );
  return controller;
}

const report = (subagentId: string, extra: Record<string, unknown> = {}) => ({
  subagentId,
  status: "running",
  background: true,
  ...extra,
});

describe("WaitingAgents", () => {
  it("says what the session is waiting for, and lists each agent when opened", () => {
    mount([
      report("a", { name: "Godel", durationMs: 90_000, totalTokens: 1200 }),
      report("b", { name: "McClintock", durationMs: 30_000, status: "failed" }),
      // Not background: the turn waited for it, so the session is not waiting on anything.
      { subagentId: "c", status: "running", background: false },
    ]);
    const row = screen.getByTestId("waiting-agents");
    // The count is what the session is *waiting* on: the failed one has finished.
    expect(row.textContent).toContain("Waiting for 1 background agent to finish");
    expect(row.getAttribute("data-waiting-count")).toBe("1");
    expect(screen.queryAllByTestId("waiting-agent-open")).toEqual([]);
    fireEvent.click(row.querySelector("button")!);
    const agents = [...row.querySelectorAll("[data-waiting-agent]")];
    expect(agents.map((li) => [li.getAttribute("data-waiting-agent"), li.getAttribute("data-waiting-status")])).toEqual([
      ["a", "running"],
      ["b", "failed"],
    ]);
    expect(agents[0]!.textContent).toContain("Godel");
    expect(agents[0]!.textContent).toContain("1m 30s");
    expect(agents[0]!.textContent).toContain("1200 tokens");
    expect(agents[1]!.textContent).toContain("failed");
  });

  it("stops one agent, and opens another's own tab through the child session", () => {
    const controller = mount(
      [report("a", { name: "Godel", canStop: true })],
      [summary(SESSION), summary("agent-a", { parentSessionId: SESSION })],
    );
    fireEvent.click(screen.getByTestId("waiting-agents").querySelector("button")!);
    fireEvent.click(screen.getByTestId("waiting-agent-stop"));
    expect(controller.stopSubagent).toHaveBeenCalledWith(SESSION, "a");
    // The open is by the child's session id, which only the roster knows.
    expect(screen.getByTestId("waiting-agent-open").getAttribute("data-session-id")).toBe("agent-a");
  });

  it("offers no Stop to a reader who cannot stop one", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.list.result", sessions: [summary(SESSION)] });
    const controller = { stopSubagent: vi.fn() } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <WaitingAgents sessionId={SESSION} events={[evt(1, report("a", { name: "Godel", canStop: true }))]} canStop={false} />
      </AppProvider>,
    );
    fireEvent.click(screen.getByTestId("waiting-agents").querySelector("button")!);
    expect(screen.queryByTestId("waiting-agent-stop")).toBeNull();
  });

  it("draws nothing when nothing is running", () => {
    mount([report("a", { status: "completed" })]);
    expect(screen.queryByTestId("waiting-agents")).toBeNull();
  });
});
