import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";

const opened = vi.hoisted(() => vi.fn(async (_id: string) => {}));
vi.mock("../openSubagent.js", () => ({ openSubagent: opened, openShell: vi.fn() }));

import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { topLevelSessions } from "../../store/subagents.js";
import { joinSessionSubagents, useOpenSubagentInPanel } from "../../hooks/useSessionSubagents.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * #1035: a subagent opens in its own tab from its tool row and from the per-turn list, the list
 * names every subagent the turn ran with how it ended, and only a child of the session being read is
 * ever opened.
 */

const PARENT = "s-parent";

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-28T10:00:00Z", lastSeq: -1, state: "dead", ...extra,
  };
}

let seq = 0;
function evt(sessionId: string, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  seq += 1;
  return { type: "session.event", sessionId, seq, ts: `2026-09-28T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}

function parentEvents(): SessionEventMsg[] {
  seq = 0;
  return [
    evt(PARENT, "user_message", { text: "split the work" }),
    evt(PARENT, "tool_call", { toolCallId: "toolu_done", name: "Agent", input: { description: "Map the parser", subagent_type: "Explore", prompt: "Map every grammar rule in the parser." } }),
    evt(PARENT, "tool_result", { toolCallId: "toolu_done", output: "Mapped 14 rules.", agentId: "aaa" }),
    evt(PARENT, "tool_call", { toolCallId: "toolu_fail", name: "Agent", input: { description: "Run the flaky suite", subagent_type: "general-purpose" } }),
    evt(PARENT, "tool_result", { toolCallId: "toolu_fail", output: "exploded", isError: true, agentId: "bbb" }),
    evt(PARENT, "tool_call", { toolCallId: "toolu_stray", name: "Agent", input: { description: "Names a stranger" } }),
    // A result naming an agent id the roster holds under a *different* parent: model output, so it
    // must not become a door into somebody else's session.
    evt(PARENT, "tool_result", { toolCallId: "toolu_stray", output: "ok", agentId: "zzz" }),
    evt(PARENT, "assistant_text", { text: "Both came back." }),
  ];
}

function mount() {
  const store = createSessionStore();
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      summary(PARENT),
      summary("agent-aaa", { parentSessionId: PARENT, parentToolCallId: "toolu_done" }),
      summary("agent-bbb", { parentSessionId: PARENT }),
      summary("s-other"),
      summary("agent-zzz", { parentSessionId: "s-other" }),
    ],
  });
  const events = parentEvents();
  for (const event of events) store.getState().applyEvent(event);
  const controller = {} as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <TranscriptRuntimeProvider events={events} sessionId={PARENT}>
        <TranscriptThread running={false} />
      </TranscriptRuntimeProvider>
    </AppProvider>,
  );
  return store;
}

beforeEach(() => {
  opened.mockClear();
});

/** A finished round folds its tool calls away; open it, and the run of calls inside it. */
function expandWork() {
  const show = screen.queryByRole("button", { name: /Show the work/u });
  if (show) fireEvent.click(show);
  for (const run of document.querySelectorAll("[data-tool-run] > button[data-tool-toggle='false']")) fireEvent.click(run);
}

describe("subagents in the transcript (#1035)", () => {
  it("opens a subagent in a panel from its own tool row", () => {
    mount();
    expandWork();
    const buttons = screen.getAllByTestId("tool-subagent-open");
    expect(buttons.map((button) => button.getAttribute("data-session-id"))).toEqual(["agent-aaa", "agent-bbb"]);
    fireEvent.click(buttons[0]!);
    expect(opened).toHaveBeenCalledWith("agent-aaa");
  });

  it("opens only a child of the session being read: an id from model output opens nothing", () => {
    mount();
    // The round is finished, so its tool calls are folded away until the work is opened.
    expandWork();
    // `agent-zzz` is a child of `s-other`, though this session's result named its id.
    expect(screen.getAllByTestId("tool-subagent-open").map((b) => b.getAttribute("data-session-id"))).toEqual(["agent-aaa", "agent-bbb"]);
  });

  it("keeps subagents off the top-level list", () => {
    const store = mount();
    const top = topLevelSessions([...store.getState().sessions.values()]).map((session) => session.sessionId);
    expect(top.sort()).toEqual(["s-other", PARENT]);
  });
});

describe("joinSessionSubagents", () => {
  it("names the child's current activity when its transcript is loaded", () => {
    const events = parentEvents();
    const child = [evt("agent-aaa", "tool_call", { toolCallId: "r1", name: "Read", input: { file_path: "/repo/src/parser.ts" } })];
    const [first] = joinSessionSubagents(PARENT, events, [summary("agent-aaa", { parentSessionId: PARENT })], new Map([["agent-aaa", child]]));
    expect(first).toMatchObject({ sessionId: "agent-aaa", name: "Explore", vendor: "claude" });
    expect(first!.activity).toMatch(/^Read .*parser\.ts$/u);
  });
});

describe("useOpenSubagentInPanel", () => {
  it("opens a child of the parent being read, and refuses any other session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [summary(PARENT), summary("agent-aaa", { parentSessionId: PARENT }), summary("s-other"), summary("agent-zzz", { parentSessionId: "s-other" })],
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <AppProvider value={{ store, controller: {} as Controller }}>{children}</AppProvider>
    );
    const { result } = renderHook(() => useOpenSubagentInPanel(PARENT), { wrapper });
    expect(result.current("agent-zzz")).toBe(false);
    expect(result.current("s-other")).toBe(false);
    expect(result.current("agent-missing")).toBe(false);
    expect(opened).not.toHaveBeenCalled();
    expect(result.current("agent-aaa")).toBe(true);
    expect(opened).toHaveBeenCalledWith("agent-aaa");
  });
});
