import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { RoundHistoryContext, roundHistoryViewKey, type RoundHistoryState } from "../transcript/roundHistory.js";
import { useSessionEdits } from "./useSessionEdits.js";

const ts = "2026-10-01T10:00:00.000Z";
function event(seq: number, kind: SessionEventMsg["event"]["kind"], data: Record<string, unknown>): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data } };
}

function editEvents(seq: number, id: string): SessionEventMsg[] {
  return [
    event(seq, "tool_call", { toolCallId: id, name: "Edit", input: { file_path: `/repo/${id}.ts`, old_string: "old", new_string: "new" } }),
    event(seq + 1, "tool_result", { toolCallId: id, output: "done", isError: false }),
  ];
}

function makeRoundHistory(events: readonly SessionEventMsg[]): RoundHistoryState {
  return {
    cached: false,
    initialLoading: false,
    events,
    historyEvents: events,
    liveEvents: [],
    rounds: [],
    summaries: new Map(),
    byId: new Map(),
    loaded: new Set(),
    loading: new Set(),
    errors: new Map(),
    expand: () => {},
    retry: () => {},
    hasLater: false,
    advance: () => {},
    reveal: () => {},
    followLatest: () => {},
    extend: () => {},
  };
}

describe("useSessionEdits", () => {
  it("skips re-renders on unrelated roundHistoryViews and streaming text updates inside RoundHistoryContext", () => {
    const store = createSessionStore();
    const events = [event(0, "user_message", { text: "first" }), ...editEvents(1, "a")];
    const history = makeRoundHistory(events);
    let renders = 0;
    let latestPaths: string[] = [];

    function Probe() {
      renders += 1;
      const edits = useSessionEdits("s-1");
      latestPaths = edits.turns.flatMap((turn) => turn.files.map((file) => file.path));
      return null;
    }

    render(
      <AppProvider value={{ store, controller: {} as Controller }}>
        <RoundHistoryContext.Provider value={history}>
          <Probe />
        </RoundHistoryContext.Provider>
      </AppProvider>,
    );

    expect(renders).toBe(1);
    expect(latestPaths).toEqual(["/repo/a.ts"]);

    // Updating roundHistoryViews must not re-render turn cards inside RoundHistoryContext.
    act(() => {
      const key = roundHistoryViewKey(store.getState().active.contextId, "s-1");
      store.setState({ roundHistoryViews: new Map([[key, events]]) });
    });
    expect(renders).toBe(1);

    // Appending streaming non-edit live events preserves the cached SessionEdits identity.
    act(() => {
      store.setState({
        transcripts: new Map([["s-1", [event(100, "assistant_text", { text: "hello" })]]]),
      });
    });
    expect(renders).toBe(1);

    // Appending a real live edit triggers a re-render with the new file.
    act(() => {
      store.setState({
        transcripts: new Map([
          ["s-1", [event(100, "assistant_text", { text: "hello" }), event(101, "user_message", { text: "second" }), ...editEvents(102, "b")]],
        ]),
      });
    });
    expect(renders).toBe(2);
    expect(latestPaths).toEqual(["/repo/a.ts", "/repo/b.ts"]);
  });

  it("works without a store provider (archive / read-only transcript fallback)", () => {
    const events = [event(0, "user_message", { text: "first" }), ...editEvents(1, "a")];
    let withContextCount = -1;
    let withoutContextCount = -1;

    function Probe({ target }: { target: "with" | "without" }) {
      const edits = useSessionEdits("s-1");
      if (target === "with") withContextCount = edits.turns.length;
      else withoutContextCount = edits.turns.length;
      return null;
    }

    render(
      <>
        <RoundHistoryContext.Provider value={makeRoundHistory(events)}>
          <Probe target="with" />
        </RoundHistoryContext.Provider>
        <Probe target="without" />
      </>,
    );

    expect(withContextCount).toBe(1);
    expect(withoutContextCount).toBe(0);
  });
});
