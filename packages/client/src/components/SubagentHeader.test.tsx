import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SubagentHeader, askParentBlock, askParentDraft, subagentControls } from "./SubagentHeader.js";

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

/** #999: "Ask the parent" drafts a message in the parent's composer, addressed to the subagent. */
describe("SubagentHeader ask the parent", () => {
  function mountAsk(
    parentState: SessionSummary["state"] = "alive",
    role: "collaborator" | "observer" = "collaborator",
    vendor: SessionSummary["vendor"] = "claude",
  ) {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        summary(PARENT, { state: parentState, vendor }),
        summary(CHILD, { vendor, parentSessionId: PARENT, parentToolCallId: "toolu_a" }),
      ],
    });
    for (const event of [
      evt(1, "user_message", { text: "go" }),
      evt(2, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "Map the parser", subagent_type: "Explore" } }),
      evt(3, "subagent", { subagentId: "aaa", toolCallId: "toolu_a", status: "running" }),
    ]) store.getState().applyEvent(event);
    store.getState().applyEvent({
      type: "presence", sessionId: PARENT,
      viewers: [{ userId: store.getState().userId, name: "Me", role, verified: true }],
    } as never);
    const controller = { stopSubagent: vi.fn(), backgroundSubagent: vi.fn(), sendInput: vi.fn() } as unknown as Controller;
    const onOpenParent = vi.fn();
    render(
      <AppProvider value={{ store, controller }}>
        <SubagentHeader sessionId={CHILD} parentSessionId={PARENT} parentTitle="parent" onOpenParent={onOpenParent} onRefresh={() => {}} />
      </AppProvider>,
    );
    return { store, controller, onOpenParent };
  }

  it("seeds the parent's composer with a draft naming the subagent and its id, opens the parent, sends nothing", () => {
    const { store, controller, onOpenParent } = mountAsk();
    fireEvent.click(screen.getByTestId("subagent-ask-parent"));
    const seed = store.getState().composerSeeds.get(PARENT);
    expect(seed).toContain("SendMessage");
    expect(seed).toContain("Explore – Map the parser");
    expect(seed).toContain("aaa");
    expect(onOpenParent).toHaveBeenCalledTimes(1);
    expect(controller.sendInput).not.toHaveBeenCalled();
    expect(store.getState().composerSeeds.has(CHILD)).toBe(false);
  });

  it.each([
    ["dead", "collaborator", "has ended"],
    ["occupied", "collaborator", "outside CADRE"],
    ["alive", "observer", "observer"],
  ] as const)("is off with a reason when the parent is %s and the reader a %s", (state, role, reason) => {
    const { store, onOpenParent } = mountAsk(state, role);
    const button = screen.getByTestId("subagent-ask-parent");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    const describedBy = button.getAttribute("aria-describedby")!;
    expect(document.getElementById(describedBy)?.textContent).toContain(reason);
    fireEvent.click(button);
    expect(store.getState().composerSeeds.size).toBe(0);
    expect(onOpenParent).not.toHaveBeenCalled();
  });
});

describe("askParentBlock / askParentDraft", () => {
  const t = ((key: string, options?: Record<string, unknown>) => `${key} ${JSON.stringify(options ?? {})}`) as never;

  it("offers the action only to a writer of a running parent", () => {
    expect(askParentBlock("alive", false)).toBeUndefined();
    expect(askParentBlock("alive", true)).toBe("session.subagents.askParentObserver");
    expect(askParentBlock("occupied", false)).toBe("session.subagents.askParentOccupied");
    expect(askParentBlock("dead", false)).toBe("session.subagents.askParentEnded");
    expect(askParentBlock(undefined, false)).toBe("session.subagents.askParentEnded");
  });

  it("names each vendor's own tool, and the id the parent knows", () => {
    const run = { name: "Nova", description: "Fix the tests", agentId: "019a-thread" };
    expect(askParentDraft(t, { vendor: "codex", sessionId: "019a-thread", run })).toContain('"tool":"send_input"');
    expect(askParentDraft(t, { vendor: "codex", sessionId: "019a-thread", run })).toContain('"id":"019a-thread"');
    expect(askParentDraft(t, { vendor: "claude", sessionId: "agent-x", run })).toContain('"tool":"SendMessage"');
    expect(askParentDraft(t, { vendor: "gemini", sessionId: "g-1", run })).toMatch(/^session\.subagents\.askParentDraftNoTool /);
    expect(askParentDraft(t, { vendor: "claude", sessionId: "agent-x", run })).toMatch(/\n\n$/);
  });

  it("still addresses this child, never a guess, when the parent's transcript is not loaded", () => {
    const claude = askParentDraft(t, { vendor: "claude", sessionId: "agent-a1d1f85", title: "Refactor the parser tests", run: undefined });
    expect(claude).toContain('"id":"a1d1f85"');
    expect(claude).toContain('"name":"Refactor the parser tests"');
    expect(askParentDraft(t, { vendor: "codex", sessionId: "019ed048-1212", run: undefined })).toContain('"id":"019ed048-1212"');
    // A run without a reported id falls back to the session's, rather than drafting an unaddressed message.
    expect(askParentDraft(t, { vendor: "claude", sessionId: "agent-bbb", run: { name: "Agent", description: "x" } }))
      .toContain('"id":"bbb"');
  });
});
