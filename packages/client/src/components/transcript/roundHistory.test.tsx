import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionRoundSummaryMsg, SessionRoundsResultMsg } from "@cadre/protocol";
import type { Controller } from "../../store/controller.js";
import type { CachedTranscript } from "../../store/relaySnapshot.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { createElement, type ReactNode } from "react";
import { ROUND_PREVIEW_WINDOW, roundPreviewEvents, useRoundHistory } from "./roundHistory.js";

const ts = "2026-10-01T10:00:00.000Z";
function event(seq: number, kind: SessionEventMsg["event"]["kind"], text: string): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq, ts, event: { kind, data: { text } } };
}
function summary(position: number): SessionRoundSummaryMsg {
  const { seq, ts: at, event: data } = event(position * 100, "user_message", `prompt ${position}`);
  return { id: `round-${position}`, head: {seq, ts: at, event: data}, tail: { seq: seq + 90, ts, event: {kind: "assistant_text", data: {text: `answer ${position}`} } }, prompt: { seq, ts: at, event: data },
    response: { seq: seq + 90, ts, event: { kind: "assistant_text", data: { text: `answer ${position}` } } },
    startedAt: ts, endedAt: ts, complete: true, toolCalls: 2000, truncated: false, outcome: "done" };
}
function result(rounds: SessionRoundSummaryMsg[], roundId?: string, events: SessionRoundsResultMsg["events"] = []): SessionRoundsResultMsg {
  return { type: "session.rounds.result", requestId: "r", machineId: "m", sessionId: "s", roundId,
    count: rounds.length, rounds, events, hasMore: false };
}
function harness(count = 40) {
  const rounds = Array.from({ length: count }, (_, index) => summary(index));
  const read = vi.fn(async (_session: string, id?: string, _cursor?: string) => result(id === undefined ? rounds : [], id));
  const controller = { readSessionRounds: read } as unknown as Controller;
  return { rounds, read, controller };
}

describe("round history loading", () => {
  it("renders a bounded Codex preview before the canonical index and disables detail in that preview", async () => {
    const { controller, rounds, read } = harness(4);
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s", change: "created",
      summary: { sessionId: "s", machineId: "local", vendor: "codex", cwd: "/repo",
        name: "conversation", status: "running", startedAt: ts, lastSeq: 0, state: "alive" } });
    controller.readOpeningRounds = vi.fn(async () => result(rounds.slice(-1)));
    let finish!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(AppProvider, { value: { controller, store }, children }),
    });
    await waitFor(() => expect(hook.current?.cached).toBe(true));
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(["round-3"]);
    act(() => hook.current!.expand("round-3"));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => finish(result(rounds)));
    expect(hook.current?.cached).toBe(false);
    expect(hook.current?.rounds).toHaveLength(4);
  });

  it("draws the latest rounds before older pages arrive and keeps the viewport stable", async () => {
    const { controller, rounds, read } = harness(24);
    const recent = rounds.slice(-ROUND_PREVIEW_WINDOW);
    let resolveOlder!: (page: SessionRoundsResultMsg) => void;
    read.mockResolvedValueOnce({ ...result(recent), hasMore: true, cursor: "recent:12:s" });
    read.mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve; }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(read.mock.calls.map((call) => call[2])).toEqual(["recent:", "recent:12:s"]);
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(recent.map(({ id }) => id));
    const firstEvents = hook.current?.events;
    act(() => hook.current?.reveal(0));
    await act(async () => resolveOlder(result(rounds.slice(0, -ROUND_PREVIEW_WINDOW))));
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(rounds.map(({ id }) => id));
    expect(hook.current?.events).toEqual(firstEvents);
  });

  it("falls back to the chronological request on an older daemon", async () => {
    const { controller, read } = harness(3);
    read.mockRejectedValueOnce(new Error("session.rounds failed: invalid round index cursor"));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(3));
    expect(read.mock.calls.map((call) => call[2])).toEqual(["recent:", undefined]);
  });

  it("keeps the newest rounds visible when an older page times out", async () => {
    const { controller, rounds, read } = harness(24);
    const recent = rounds.slice(-ROUND_PREVIEW_WINDOW);
    const first = { ...result(recent), hasMore: true, cursor: "recent:12:s" };
    read.mockResolvedValueOnce(first);
    read.mockRejectedValueOnce(new Error("session.rounds s timeout"));
    const newer = [...rounds.slice(-(ROUND_PREVIEW_WINDOW - 1)), summary(24)];
    let resolveOlder!: (page: SessionRoundsResultMsg) => void;
    read.mockResolvedValueOnce({ ...first, rounds: newer, cursor: "recent:13:s" });
    read.mockImplementationOnce(() => new Promise((resolve) => { resolveOlder = resolve; }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(hook.current?.initialLoading).toBe(false);
    expect(hook.current?.rounds).toHaveLength(ROUND_PREVIEW_WINDOW);
    await waitFor(() => expect(hook.current?.rounds.at(-1)?.key).toBe("round-24"), { timeout: 2_500 });
    expect(hook.current?.rounds).toHaveLength(ROUND_PREVIEW_WINDOW);
    await act(async () => resolveOlder(result(rounds.slice(0, 13))));
    expect(hook.current?.rounds).toHaveLength(25);
  });

  it("restarts an invalidated backfill once before backing off without hiding the newest rounds", async () => {
    const { controller, rounds, read } = harness(24);
    const recent = rounds.slice(-ROUND_PREVIEW_WINDOW);
    const opening = { ...result(recent), hasMore: true, cursor: "recent:12:s" };
    const changed = "round index changed; reload the index";
    let finishRestart!: (page: SessionRoundsResultMsg) => void;
    read.mockResolvedValueOnce(opening);
    read.mockRejectedValueOnce(new Error(`session.rounds s: ${changed} (older page)`));
    read.mockImplementationOnce(() => new Promise((resolve) => { finishRestart = resolve; }));
    read.mockResolvedValueOnce({ ...result([]), error: changed });
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(3);
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(recent.map(({ id }) => id));
    await act(async () => finishRestart(opening));
    expect(read.mock.calls.map((call) => call[2])).toEqual(["recent:", "recent:12:s", "recent:", "recent:12:s"]);
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(recent.map(({ id }) => id));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(24), { timeout: 2_500 });
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("preserves messages received before a delayed cache read completes", () => {
    const { controller, rounds, read } = harness(1);
    read.mockImplementation(() => new Promise(() => {}));
    const { result: hook, rerender } = renderHook(({ live, cached }) => useRoundHistory("s", controller, live, cached),
      { initialProps: { live: [] as SessionEventMsg[], cached: undefined as CachedTranscript | undefined } });
    const next = { ...event(100, "assistant_text", "new response"), ts: "2026-10-01T10:00:01.000Z" };
    rerender({ live: [next], cached: undefined });
    rerender({ live: [next], cached: { takenAt: Date.parse(ts), events: [], rounds } });
    expect(hook.current?.cached).toBe(true);
    expect(hook.current?.events.at(-1)).toEqual(next);
  });

  it("keeps new live messages visible while the cached index is on screen", () => {
    const { controller, rounds, read } = harness(1);
    read.mockImplementation(() => new Promise(() => {}));
    const cached = { takenAt: Date.parse(ts), events: [], rounds };
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live, cached),
      { initialProps: { live: [] as SessionEventMsg[] } });
    const next = { ...event(100, "assistant_text", "new response"), ts: "2026-10-01T10:00:01.000Z" };
    rerender({ live: [next] });
    expect(hook.current?.cached).toBe(true);
    expect(hook.current?.events.at(-1)).toEqual(next);
  });

  it("does not carry cached navigation offsets into the complete index", async () => {
    const { controller, rounds, read } = harness(40);
    let resolve!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const cached = { takenAt: 0, events: [], rounds: rounds.slice(-ROUND_PREVIEW_WINDOW) };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, [], cached));
    act(() => { hook.current!.reveal(0); hook.current!.extend(); });
    await act(async () => resolve(result(rounds)));
    expect(hook.current?.events[0]).toEqual(roundPreviewEvents(rounds[40 - ROUND_PREVIEW_WINDOW]!, "s")[0]);
  });

  it("draws cached previews without replay notices or detail requests until the index arrives", async () => {
    const { controller, rounds, read } = harness(1);
    let resolve!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const notice = { ...event(99, "status", ""), event: { kind: "status" as const, data: { phase: "informational" } } };
    const cached = { takenAt: 0, events: [notice], rounds };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, [notice], cached));
    expect(hook.current?.cached).toBe(true);
    expect(hook.current?.events).toEqual(roundPreviewEvents(rounds[0]!, "s"));
    expect(hook.current?.liveEvents).toEqual([]);
    act(() => hook.current!.expand(rounds[0]!.id));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => resolve(result(rounds)));
    expect(hook.current?.cached).toBe(false);
  });

  it("deduplicates undated replay despite different synthesized timestamps", async () => {
    const { controller, rounds } = harness(1);
    const round = rounds[0]!;
    for (const preview of [round.head, round.prompt!, round.response!, round.tail]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    const live = [event(1, "user_message", "prompt 0"), event(2, "assistant_text", "answer 0")].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, live));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents).toEqual([]);
    expect(hook.current?.events).toHaveLength(2);
  });
  /**
   * **A send from an older page must land on a page that keeps following.** `reveal` pins the page
   * to a position, so the round the send adds - and the reply - fell past its end and were dropped
   * from view. `followLatest` clears the pin, so a round the index gains afterwards is still shown.
   */
  it.each([
    ["followLatest", true],
    ["reveal to the newest", false],
  ] as const)("%s from an older page keeps a round added afterwards in view: %s", async (how, followsGrowth) => {
    const { controller, rounds, read } = harness(40);
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    act(() => hook.current!.reveal(0));
    expect(hook.current?.hasLater).toBe(true);

    act(() => {
      if (how === "followLatest") hook.current!.followLatest();
      else hook.current!.reveal(hook.current!.rounds.length - 1);
    });
    expect(hook.current?.hasLater).toBe(false);

    // The send: the index gains a round, and the live stream carries its prompt.
    const added = summary(40);
    read.mockImplementation(async (_session: string, id?: string) => result(id === undefined ? [...rounds, added] : [], id));
    rerender({ live: [event(4_000, "user_message", "prompt 40")] });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(1), { timeout: 3_000 });
    // What the reader sees: is the message they just sent on the page?
    const onPage = () => (hook.current?.events ?? []).some((e) => (e.event.data as { text?: string } | undefined)?.text === "prompt 40");
    if (followsGrowth) await waitFor(() => expect(onPage()).toBe(true), { timeout: 3_000 });
    else {
      await act(async () => { await new Promise((r) => setTimeout(r, 800)); });
      expect(onPage()).toBe(false);
    }
  });

  it("keeps each block of the final response in its preview", () => {
    const round = summary(0);
    round.responses = [{ seq: 80, ts, event: { kind: "assistant_text", data: { text: "first block" } } }, round.response!];
    expect(roundPreviewEvents(round, "s").map((entry) => entry.seq)).toEqual([0, 80, 90]);
  });

  it("preserves an identical reply arriving during an initially empty index request", async () => {
    const { controller, rounds, read } = harness(1);
    for (const preview of [rounds[0]!.head, rounds[0]!.prompt!, rounds[0]!.response!, rounds[0]!.tail]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    let resolve!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    rerender({ live: [event(1, "assistant_text", "answer 0")] });
    await act(async () => resolve(result(rounds)));
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual([1]);
  });

  it("matches an undated state tail without comparing history metadata", async () => {
    const { controller, rounds } = harness(1);
    const state = { kind: "state_update" as const, data: { state: "idle" } };
    rounds[0]!.tail = { seq: 99, ts, event: { ...state, data: { ...state.data, _historyUndated: true } } };
    const live = [event(1, "user_message", "prompt 0"), event(2, "assistant_text", "answer 0"), { ...event(3, "state_update", ""), ts: "2026-10-01T11:00:00.000Z", event: state }];
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, live));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents).toEqual([]);
  });

  it.each([false, true])("never reconciles undated replay across a fresh prompt (already arrived: %s)", async (alreadyArrived) => {
    const { controller, rounds, read } = harness(1);
    const round = rounds[0]!;
    round.tail = { seq: 99, ts, event: { kind: "state_update", data: { state: "idle" } } };
    for (const preview of [round.head, round.prompt!, round.response!, round.tail]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    let resolve!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const live = [event(1, "user_message", "prompt 0"), event(2, "user_message", "fresh prompt"), event(3, "assistant_text", "answer 0"), { ...event(4, "state_update", ""), event: { kind: "state_update" as const, data: { state: "idle" } } }].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: alreadyArrived ? live : [] as SessionEventMsg[] } });
    rerender({ live });
    await act(async () => resolve(result(rounds)));
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual(alreadyArrived ? [2, 3, 4] : [1, 2, 3, 4]);
  });

  it("does not let an unanchored undated completion hide a different live turn", async () => {
    const { controller, rounds } = harness(1);
    rounds[0]!.tail = { seq: 99, ts, event: { kind: "state_update", data: { state: "idle", _historyUndated: true } } };
    const live = [event(1, "user_message", "new prompt"), event(2, "assistant_text", "new answer"), { ...event(3, "state_update", ""), event: { kind: "state_update" as const, data: { state: "idle" } } }].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, live));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });

  it("reconciles anchored initial replay while preserving the following identical reply", async () => {
    const { controller, rounds, read } = harness(1);
    for (const preview of [rounds[0]!.head, rounds[0]!.prompt!, rounds[0]!.response!, rounds[0]!.tail]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    let resolve!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    const live = [event(1, "user_message", "prompt 0"), event(2, "assistant_text", "answer 0"), event(3, "assistant_text", "answer 0")].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    rerender({ live });
    await act(async () => resolve(result(rounds)));
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual([3]);
  });

  it("retains undated replay provenance after loading original details without a tail match", async () => {
    const { controller, rounds, read } = harness(1);
    const round = rounds[0]!;
    round.tail = { seq: 99, ts, event: { kind: "status", data: { phase: "task_complete" } } };
    for (const preview of [round.head, round.prompt!, round.response!]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    const live = [event(1, "assistant_text", "answer 0")].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, live));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents).toEqual([]);
    read.mockResolvedValueOnce(result([], "round-0", [{ seq: 90, ts, event: { kind: "assistant_text", data: { text: "answer 0" } } }]));
    act(() => hook.current?.expand("round-0"));
    await waitFor(() => expect(hook.current?.loaded.has("round-0")).toBe(true));
    expect(hook.current?.liveEvents).toEqual([]);
  });

  it("preserves a later identical reply after the undated replay watermark", async () => {
    const { controller, rounds } = harness(1);
    const round = rounds[0]!;
    for (const preview of [round.head, round.prompt!, round.response!, round.tail]) preview.event.data = { ...preview.event.data as Record<string, unknown>, _historyUndated: true };
    const replay = [event(1, "user_message", "prompt 0"), event(2, "assistant_text", "answer 0")].map((entry) => ({ ...entry, ts: "2026-10-01T11:00:00.000Z" }));
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: replay } });
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    rerender({ live: [...replay, { ...event(3, "assistant_text", "answer 0"), ts: "2026-10-01T12:00:00.000Z" }] });
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual([3]);
  });

  it("uses the first completion after its response when completion phases share a timestamp", async () => {
    const { controller, rounds } = harness(1);
    const completed = { kind: "status" as const, data: { phase: "task_complete" } };
    rounds[0]!.tail = { seq: 99, ts, event: completed };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, [event(1, "assistant_text", "answer 0"),
      { ...event(2, "status", ""), event: completed }, event(3, "user_message", "second"),
      event(4, "assistant_text", "new response"), { ...event(5, "status", ""), event: completed }]));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(2));
    expect(hook.current?.liveEvents.map((entry) => entry.seq)).toEqual([3, 4, 5]);
  });

  it("starts the index request immediately while streaming revisions arrive", async () => {
    const { controller, read } = harness(1);
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    expect(read).toHaveBeenCalledTimes(1);
    for (let seq = 0; seq < 10; seq++) rerender({ live: [event(seq, "assistant_text", "streaming")] });
    expect(read).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
  });

  it.each(["empty", "refused"])("clears stale index on a %s refresh", async (failure) => {
    const { controller, read } = harness(1);
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    if (failure === "empty") read.mockResolvedValueOnce(result([]));
    else read.mockRejectedValueOnce(new Error("refused"));
    rerender({ live: [event(1, "assistant_text", "changed")] });
    await waitFor(() => expect(hook.current).toBeUndefined());
  });

  it("discards an outstanding detail after navigating away", async () => {
    const { controller, read } = harness();
    let resolve!: (page: SessionRoundsResultMsg) => void;
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(40));
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    act(() => hook.current?.expand("round-39"));
    act(() => hook.current?.reveal(0));
    await act(async () => resolve(result([], "round-39", [{ seq: 3980, ts, event: { kind: "assistant_text", data: { text: "stale detail" } } }])));
    expect(hook.current?.loaded.has("round-39")).toBe(false);
    expect(hook.current?.events.some((entry) => entry.seq === 3980)).toBe(false);
  });

  it("lets pending details finish before publishing a streaming index refresh", async () => {
    const { controller, read, rounds } = harness(1);
    let resolve!: (page: SessionRoundsResultMsg) => void;
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), { initialProps: { live: [] as SessionEventMsg[] } });
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    act(() => hook.current?.expand("round-0"));
    rounds[0] = { ...rounds[0]!, toolCalls: 2001 };
    rerender({ live: [event(1, "assistant_text", "streaming")] });
    await act(async () => { await new Promise((done) => setTimeout(done, 600)); });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => resolve(result([], "round-0", [{ seq: 80, ts, event: { kind: "assistant_text", data: { text: "loaded detail" } } }])));
    expect(hook.current?.loaded.has("round-0")).toBe(true);
    expect(hook.current?.events.some((entry) => entry.seq === 80)).toBe(true);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  });

  it.each([false, true])("reuses a completed refresh only for its requested revision (superseded: %s)", async (superseded) => {
    const { controller, read } = harness(1);
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live), {
      initialProps: { live: [] as SessionEventMsg[] },
    });
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    let finishIndex!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { finishIndex = resolve; }));
    rerender({ live: [event(1, "assistant_text", "streaming")] });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    let finishDetail!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { finishDetail = resolve; }));
    act(() => hook.current?.expand("round-0"));
    const refreshed = result([summary(9)]);
    await act(async () => finishIndex(refreshed));
    expect(hook.current?.rounds.map(({ key }) => key)).toContain("round-0");
    expect(hook.current?.rounds.map(({ key }) => key)).not.toContain("round-9");

    if (superseded) {
      read.mockResolvedValueOnce(result([summary(10)]));
      rerender({ live: [event(2, "assistant_text", "later")] });
    }
    await act(async () => finishDetail(result([], "round-0")));
    await waitFor(() => expect(hook.current?.rounds.map(({ key }) => key)).toContain(superseded ? "round-10" : "round-9"));
    expect(hook.current?.rounds.map(({ key }) => key)).not.toContain("round-0");
    expect(read).toHaveBeenCalledTimes(superseded ? 4 : 3);
  });

  it("does not replay the second of two identical indexed reply blocks", async () => {
    const { controller, rounds } = harness(1);
    const first = { seq: 80, ts, event: { kind: "assistant_text" as const, data: { text: "same block" } } };
    const second = { ...first, seq: 90 };
    rounds[0] = { ...rounds[0]!, response: second, responses: [first, second], tail: second };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, [event(0, "user_message", "prompt 0"), event(1, "assistant_text", "same block"), event(2, "assistant_text", "same block")]));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents).toEqual([]);
    expect(hook.current?.events.map((entry) => entry.seq)).toEqual([0, 80, 90]);
  });

  it("retains a fresh identical reply when earlier replay anchors have fallen out", async () => {
    const { controller, rounds } = harness(1);
    const first = { seq: 80, ts, event: { kind: "assistant_text" as const, data: { text: "same block" } } };
    const second = { ...first, seq: 90 };
    rounds[0] = { ...rounds[0]!, response: second, responses: [first, second], tail: second };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, [event(1, "assistant_text", "same block"), event(2, "assistant_text", "same block")]));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.liveEvents.at(-1)?.seq).toBe(2);
  });
  it("indexes every dot without requesting details, and bounds both initial rendering and a first-dot jump", async () => {
    const { controller, read } = harness();
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    expect(hook.current?.events).toEqual([]);
    expect(hook.current?.initialLoading).toBe(true);
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(40));
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[1]).toBeUndefined();
    expect(hook.current?.events).toHaveLength(ROUND_PREVIEW_WINDOW * 2);
    expect(hook.current?.events[0]?.seq).toBe(2800);
    act(() => hook.current?.reveal(0));
    expect(hook.current?.events[0]?.seq).toBe(0);
    expect(hook.current?.events).toHaveLength(ROUND_PREVIEW_WINDOW * 2);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("fetches every detail page on expansion and publishes earliest work first", async () => {
    const { controller, read } = harness(1);
    read.mockImplementation(async (_s, id, cursor) => id === undefined ? result([summary(0)]) : {
      ...result([], id, [{ seq: cursor === "forward:" ? 20 : 80, ts, event: { kind: "tool_call", data: { toolCallId: "t", name: "Read", input: { file_path: "/a" } } } }]),
      hasMore: cursor === "forward:", cursor: cursor === "forward:" ? "forward:80:s" : undefined,
    });
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    act(() => { hook.current?.expand("round-0"); hook.current?.expand("round-0"); });
    await waitFor(() => expect(hook.current?.loaded.has("round-0")).toBe(true));
    expect(read).toHaveBeenCalledTimes(3);
    expect(hook.current?.events.map((entry) => entry.seq)).toEqual([0, 20, 80, 90]);
    expect(read.mock.calls.filter((call) => call[1] === "round-0")).toEqual([
      ["s", "round-0", "forward:"],
      ["s", "round-0", "forward:80:s"],
    ]);
  });

  it("loads and orders older-engine pages without exposing a manual paging action", async () => {
    const { controller, read } = harness(1);
    read.mockImplementation(async (_session, id, cursor) => {
      if (id === undefined) return result([summary(0)]);
      if (cursor === "forward:") return { ...result([], id), error: "invalid round detail cursor" };
      return {
        ...result([], id, [event(cursor === undefined ? 80 : 20, "assistant_text", "work")]),
        hasMore: cursor === undefined,
        cursor: cursor === undefined ? "older" : undefined,
      };
    });
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    act(() => hook.current?.expand("round-0"));
    await waitFor(() => expect(hook.current?.loaded.has("round-0")).toBe(true));
    expect(hook.current?.events.map((entry) => entry.seq)).toEqual([0, 20, 80, 90]);
    expect(read.mock.calls.slice(1).map((call) => call[2])).toEqual(["forward:", undefined, "older"]);
  });

  it("releases details outside the visible group and fetches them again on returning", async () => {
    const { controller, read } = harness();
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(40));
    act(() => hook.current?.expand("round-39"));
    await waitFor(() => expect(hook.current?.loaded.has("round-39")).toBe(true));
    act(() => hook.current?.reveal(0));
    await waitFor(() => expect(hook.current?.loaded.has("round-39")).toBe(false));
    act(() => hook.current?.reveal(39));
    act(() => hook.current?.expand("round-39"));
    await waitFor(() => expect(hook.current?.loaded.has("round-39")).toBe(true));
    expect(read.mock.calls.filter((call) => call[1] === "round-39")).toHaveLength(2);
  });

  it("retains a new live prompt with the same timestamp as the indexed response and immediately adds its dot", async () => {
    const { controller } = harness(1);
    const { result: hook, rerender } = renderHook(({ live }) => useRoundHistory("s", controller, live),
      { initialProps: { live: [event(1, "assistant_text", "answer 0")] } });
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    rerender({ live: [event(1, "assistant_text", "answer 0"), event(2, "user_message", "next prompt")] });
    expect(hook.current?.rounds).toHaveLength(2);
    expect(hook.current?.events.map((entry) => entry.seq)).toEqual([0, 90, 2]);
  });

  it("merges a live steer into the current round without adding a history dot", async () => {
    const { controller } = harness(1);
    const steer = { ...event(2, "user_message", "narrow it to Source"), event: {
      kind: "user_message" as const,
      data: { text: "narrow it to Source", steer: true },
    } };
    const { result: hook } = renderHook(() => useRoundHistory("s", controller,
      [event(1, "assistant_text", "answer 0"), steer]));
    await waitFor(() => expect(hook.current?.initialLoading).toBe(false));
    expect(hook.current?.rounds).toHaveLength(1);
    expect(hook.current?.events.map((entry) => entry.seq)).toEqual([0, 90, 2]);
  });

  it("locates the replay seam when an already-received new prompt shares the snapshot timestamp", async () => {
    const { controller } = harness(1);
    const { result: hook } = renderHook(() => useRoundHistory("s", controller,
      [event(1, "assistant_text", "answer 0"), event(2, "user_message", "new prompt")]));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(2));
    expect(hook.current?.events.at(-1)?.seq).toBe(2);
  });

  it("falls back on index refusal and exposes detail errors with retry", async () => {
    const { controller, read } = harness(1);
    read.mockRejectedValueOnce(new Error("unsupported"));
    const fallback = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(fallback.result.current).toBeUndefined());
    fallback.unmount();
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    read.mockRejectedValueOnce(new Error("read failed"));
    act(() => hook.current?.expand("round-0"));
    await waitFor(() => expect(hook.current?.errors.get("round-0")).toContain("read failed"));
    act(() => hook.current?.retry("round-0"));
    await waitFor(() => expect(hook.current?.loaded.has("round-0")).toBe(true));
    expect(hook.current?.errors.size).toBe(0);
  });

  /**
   * A daemon restart used to take the round index with it.
   *
   * A failed index read was treated as "this daemon cannot do that" and set `disabled` for the life
   * of the pane: the reader kept the plain window, and a daemon that came back a second later was
   * never asked again. A failure that is not a refusal is retried instead - after a backoff, so a
   * daemon that stays down is not asked twice a second.
   */
  it("asks the round index again after a transient failure, and stops once it answers", async () => {
    const { controller, read } = harness(1);
    read.mockRejectedValueOnce(new Error("session.rounds s timeout"));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    // The first retry is a second away; this time the daemon answers.
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1), { timeout: 3_000 });
    const asked = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // Answered once, and not asked again for an unchanged revision.
    expect(read.mock.calls.length).toBe(asked);
  });

  it("ignores an old detail request after switching sessions", async () => {
    const { controller, read } = harness(1);
    let resolve!: (page: SessionRoundsResultMsg) => void;
    const { result: hook, rerender } = renderHook(({ session }) => useRoundHistory(session, controller, []), { initialProps: { session: "s" } });
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(1));
    read.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    act(() => hook.current?.expand("round-0"));
    rerender({ session: "other" });
    act(() => resolve(result([], "round-0", [{ seq: 50, ts, event: { kind: "assistant_text", data: {text:"old detail"} } }])));
    expect(hook.current?.events).toEqual([]);
    expect(hook.current?.loaded.size).toBe(0);
  });

  it("uses bounded opening previews for Claude sessions before the canonical index settles", async () => {
    const { controller, rounds, read } = harness(4);
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s", change: "created",
      summary: { sessionId: "s", machineId: "local", vendor: "claude", cwd: "/repo",
        name: "claude chat", status: "running", startedAt: ts, lastSeq: 0, state: "alive" } });
    controller.readOpeningRounds = vi.fn(async () =>
      result([{ ...rounds[3]!, id: "opening:3:s" }]));
    let finish!: (page: SessionRoundsResultMsg) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(AppProvider, { value: { controller, store }, children }),
    });
    await waitFor(() => expect(hook.current?.cached).toBe(true));
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(["opening:3:s"]);
    await act(async () => finish(result(rounds)));
    expect(hook.current?.cached).toBe(false);
    expect(hook.current?.rounds).toHaveLength(4);
  });

  it("accepts a canonical opening reply directly without firing a redundant recent: read", async () => {
    const { controller, rounds, read } = harness(4);
    const canonicalRounds = rounds.map((r, i) => ({ ...r, revision: `rev-${i}` }));
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s", change: "created",
      summary: { sessionId: "s", machineId: "local", vendor: "claude", cwd: "/repo",
        name: "short chat", status: "running", startedAt: ts, lastSeq: 0, state: "alive" } });
    const openingPage = result(canonicalRounds);
    controller.readOpeningRounds = vi.fn(async () => openingPage);
    controller.peekSessionRounds = vi.fn((_id: string, cursor: string) =>
      cursor === "recent:opening" ? openingPage : undefined);

    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(AppProvider, { value: { controller, store }, children }),
    });
    // Seeded synchronously on the very first render via peekSessionRounds.
    expect(hook.current?.initialLoading).toBe(false);
    expect(hook.current?.cached).toBe(false);
    expect(hook.current?.rounds).toHaveLength(4);

    await act(async () => { await new Promise((r) => setTimeout(r, 150)); });
    expect(read).not.toHaveBeenCalled();
  });

  it("does not trigger a redundant 500ms index refetch when attach replay matches the loaded index, but refreshes on new live messages", async () => {
    const { controller, read } = harness(2);
    const { result: hook, rerender } = renderHook(
      ({ live }) => useRoundHistory("s", controller, live),
      { initialProps: { live: [] as SessionEventMsg[] } },
    );
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(2));
    expect(read).toHaveBeenCalledTimes(1);

    // Attach replay arrives with the exact same final answer already in the canonical index.
    rerender({ live: [event(1, "assistant_text", "answer 1")] });
    await act(async () => { await new Promise((r) => setTimeout(r, 650)); });
    expect(read).toHaveBeenCalledTimes(1);

    // A genuinely new live prompt after the index watermark MUST still trigger a refresh.
    rerender({
      live: [
        event(1, "assistant_text", "answer 1"),
        { ...event(2, "user_message", "brand new prompt"), ts: "2026-10-01T10:00:05.000Z" },
      ],
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 1_500 });
  });

  it("ignores a bare synthetic idle state_update from initial mirror attach without refilling the round index", async () => {
    const { controller, read } = harness(2);
    const { result: hook, rerender } = renderHook(
      ({ live }) => useRoundHistory("s", controller, live),
      { initialProps: { live: [] as SessionEventMsg[] } },
    );
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(2));
    expect(read).toHaveBeenCalledTimes(1);

    // Mirror tailer emits a synthetic undated idle state_update at EOF on cold attach.
    rerender({
      live: [{
        type: "session.event", sessionId: "s", seq: 10, ts: "2026-10-01T10:00:02.000Z",
        event: { kind: "state_update", data: { state: "idle" } },
      }],
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 650)); });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("refreshes the round index when a bare idle state_update completes an in-progress round", async () => {
    const { controller, rounds, read } = harness(2);
    rounds[1]!.complete = false;
    rounds[1]!.outcome = undefined;
    const { result: hook, rerender } = renderHook(
      ({ live }) => useRoundHistory("s", controller, live),
      { initialProps: { live: [] as SessionEventMsg[] } },
    );
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(2));
    expect(read).toHaveBeenCalledTimes(1);

    // An in-progress round completing with `{ state: "idle" }` (no `stopReason`) MUST trigger refresh.
    rerender({
      live: [{
        type: "session.event", sessionId: "s", seq: 10, ts: "2026-10-01T10:00:02.000Z",
        event: { kind: "state_update", data: { state: "idle" } },
      }],
    });
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 1_500 });
  });

  it("keeps a provisional opening preview visible during canonical index timeout recovery", async () => {
    const { controller, rounds, read } = harness(4);
    const store = createSessionStore();
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s", change: "created",
      summary: { sessionId: "s", machineId: "local", vendor: "codex", cwd: "/repo",
        name: "long chat", status: "running", startedAt: ts, lastSeq: 0, state: "occupied" } });
    controller.readOpeningRounds = vi.fn(async () =>
      result([{ ...rounds[3]!, id: "opening:3:s" }]));
    read.mockRejectedValueOnce(new Error("session.rounds s timeout"));
    read.mockResolvedValueOnce(result(rounds));

    const { result: hook } = renderHook(() => useRoundHistory("s", controller, []), {
      wrapper: ({ children }: { children: ReactNode }) => createElement(AppProvider, { value: { controller, store }, children }),
    });
    await waitFor(() => expect(hook.current?.rounds.map(({ key }) => key)).toEqual(["opening:3:s"]));
    // First canonical read timed out: opening preview MUST remain readable on screen (not blank/fallback).
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(hook.current?.initialLoading).toBe(false);
    expect(hook.current?.rounds.map(({ key }) => key)).toEqual(["opening:3:s"]);
    // Retry succeeds and hands off cleanly to the canonical index.
    await waitFor(() => expect(hook.current?.rounds).toHaveLength(4), { timeout: 2_500 });
    expect(hook.current?.cached).toBe(false);
  });
});
