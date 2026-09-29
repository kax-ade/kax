import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SubagentHeader, subagentControls } from "./SubagentHeader.js";

/** #1035 / #1054: a subagent tab's Stop and "Send to background", offered only when they can work. */

const PARENT = "s-parent";
const CHILD = "agent-aaa";

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-28T10:00:00Z", lastSeq: -1, state: "dead", ...extra,
  };
}

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: PARENT, seq, ts: `2026-09-28T10:00:0${seq}Z`, event: { kind, data } };
}

function mount(
  report: Record<string, unknown>,
  role: "collaborator" | "observer" = "collaborator",
  parentState: SessionSummary["state"] = "alive",
  viewerId?: string,
) {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [summary(PARENT, { state: parentState }), summary(CHILD, { parentSessionId: PARENT, parentToolCallId: "toolu_a" })],
  });
  for (const event of [
    evt(1, "user_message", { text: "go" }),
    evt(2, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "Map the parser" } }),
    evt(3, "subagent", { subagentId: "aaa", toolCallId: "toolu_a", status: "running", ...report }),
  ]) store.getState().applyEvent(event);
  store.getState().applyEvent({
    type: "presence", sessionId: PARENT,
    viewers: [{ userId: viewerId ?? store.getState().userId, name: "Me", role, verified: true }],
  } as never);
  const controller = { stopSubagent: vi.fn(), backgroundSubagent: vi.fn() } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <SubagentHeader sessionId={CHILD} parentSessionId={PARENT} parentTitle="parent" onOpenParent={() => {}} onRefresh={() => {}} />
    </AppProvider>,
  );
  return controller;
}

describe("SubagentHeader controls", () => {
  it("stops the agent and sends it to the background, addressed as the daemon expects", () => {
    const controller = mount({ canStop: true, canBackground: true });
    fireEvent.click(screen.getByTestId("subagent-stop"));
    expect(controller.stopSubagent).toHaveBeenCalledWith(PARENT, "aaa");
    fireEvent.click(screen.getByTestId("subagent-background"));
    expect(controller.backgroundSubagent).toHaveBeenCalledWith(PARENT, "toolu_a");
  });

  it("offers neither to an observer of the parent, nor what the report says cannot be done", () => {
    mount({ canStop: true, canBackground: true }, "observer");
    expect(screen.queryByTestId("subagent-stop")).toBeNull();
    expect(screen.queryByTestId("subagent-background")).toBeNull();
  });

  it("offers nothing once the parent is no longer alive: the daemon would refuse", () => {
    mount({ canStop: true, canBackground: true }, "collaborator", "dead");
    expect(screen.queryByTestId("subagent-stop")).toBeNull();
    expect(screen.queryByTestId("subagent-background")).toBeNull();
  });

  it("follows the report: nothing for a finished agent or one that cannot be stopped", () => {
    expect(subagentControls({ status: "completed", subagentId: "a", canStop: true, canBackground: true }, false)).toEqual({ stop: false, background: false });
    expect(subagentControls({ status: "running", subagentId: "a", canStop: false, canBackground: false }, false)).toEqual({ stop: false, background: false });
    expect(subagentControls({ status: "running", canStop: true }, false)).toEqual({ stop: false, background: false });
    expect(subagentControls({ status: "running", subagentId: "a", canStop: true, canBackground: true }, false)).toEqual({ stop: true, background: true });
  });
});
