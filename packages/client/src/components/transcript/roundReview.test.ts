import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { sessionEdits } from "../../diff/fileEdits.js";
import { joinRoundReviewEvents, mergeRoundReviewEvents } from "./roundReview.js";
import { editsOfEvents, editsOfIndexedReviewEvents, editsOfRoundEvents } from "../diff/useSessionEdits.js";

const ts = "2026-10-01T10:00:00.000Z";
function event(seq: number, kind: SessionEventMsg["event"]["kind"], data: Record<string, unknown>): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq, ts, event: { kind, data } };
}
function edit(seq: number, id: string) {
  return [event(seq, "tool_call", { toolCallId: id, name: "Edit", input: { file_path: `/a/${id}`, old_string: "old", new_string: "new" } }),
    event(seq + 1, "tool_result", { toolCallId: id, output: "done", isError: false })];
}
describe("indexed Review history", () => {
  it("shares the turn-card diff for one snapshot but invalidates either changed input", () => {
    const history = [event(0, "user_message", { text: "first" }), ...edit(1, "a")];
    const live: SessionEventMsg[] = [];
    const first = editsOfRoundEvents(history, live);
    expect(editsOfRoundEvents(history, live)).toBe(first);
    const appended = [event(100, "user_message", { text: "second" }), ...edit(101, "b")];
    expect(editsOfRoundEvents(history, appended).turns.map((turn) => turn.files[0]?.path)).toEqual(["/a/a", "/a/b"]);
    expect(editsOfRoundEvents(history.slice(0, 1), live).turns).toEqual([]);
    expect(editsOfRoundEvents(history, live)).toBe(first);
  });

  it("reuses cached edits across streaming non-edit live appends and invalidates on new edits", () => {
    const history = [
      event(0, "user_message", { text: "first" }),
      event(1, "tool_call", { toolCallId: "sub-1", name: "Edit", subagentId: "child", input: { file_path: "/sub", old_string: "a", new_string: "b" } }),
      ...edit(2, "a"),
    ];
    const base = editsOfRoundEvents(history, []);
    // Subagent events are excluded from visible prompt indices even on the empty-live fast path.
    expect(base.turnByPromptIndex.get(0)?.files[0]?.path).toBe("/a/a");

    const streamingOnly = [event(100, "assistant_text", { text: "Thinking..." })];
    const streamingMore = [...streamingOnly, event(101, "assistant_text", { text: "Done." }), event(102, "status", { phase: "running" })];
    expect(editsOfRoundEvents(history, streamingOnly)).toBe(base);
    expect(editsOfRoundEvents(history, streamingMore)).toBe(base);

    const liveEdit = [...streamingMore, event(103, "user_message", { text: "second" }), ...edit(104, "b")];
    const afterLiveEdit = editsOfRoundEvents(history, liveEdit);
    expect(afterLiveEdit).not.toBe(base);
    expect(afterLiveEdit.turns.map((turn) => turn.files[0]?.path)).toEqual(["/a/a", "/a/b"]);

    // Trailing streaming deltas after a live edit also reuse the cached result.
    const liveEditThenText = [...liveEdit, event(106, "assistant_text", { text: "Updated b." })];
    expect(editsOfRoundEvents(history, liveEditThenText)).toBe(afterLiveEdit);

    // Changing an earlier structural event invalidates the prefix match.
    const alteredPrefix = [
      ...streamingMore,
      event(103, "user_message", { text: "second" }),
      ...edit(104, "c"),
      event(106, "assistant_text", { text: "Updated c." }),
    ];
    expect(editsOfRoundEvents(history, alteredPrefix).turns.map((turn) => turn.files[0]?.path)).toEqual(["/a/a", "/a/c"]);
  });

  it("caches indexed review edits and avoids thrashing editsOfEvents on shared empty live arrays", () => {
    const indexedA = [event(0, "user_message", { text: "first" }), ...edit(1, "a")];
    const indexedB = [event(0, "user_message", { text: "other" }), ...edit(1, "b")];
    const empty: SessionEventMsg[] = [];

    const reviewA = editsOfIndexedReviewEvents(indexedA, empty);
    expect(editsOfIndexedReviewEvents(indexedA, [event(50, "assistant_text", { text: "hi" })])).toBe(reviewA);
    // Subagent edits are excluded by `sessionEdits` (#1033) and must not invalidate the cached review edits.
    expect(
      editsOfIndexedReviewEvents(indexedA, [
        event(50, "tool_call", { toolCallId: "sub-edit", name: "Edit", subagentId: "child", input: { file_path: "/sub", old_string: "a", new_string: "b" } }),
        event(51, "tool_result", { toolCallId: "sub-edit", subagentId: "child", output: "done", isError: false }),
      ]),
    ).toBe(reviewA);
    expect(editsOfIndexedReviewEvents(indexedA, [event(51, "user_message", { text: "next" }), ...edit(52, "c")]).turns).toHaveLength(2);
    expect(editsOfIndexedReviewEvents(indexedA, empty)).toBe(reviewA);

    const legacyA = editsOfEvents(indexedA, empty);
    const legacyB = editsOfEvents(indexedB, empty);
    expect(legacyA.turns[0]?.files[0]?.path).toBe("/a/a");
    expect(legacyB.turns[0]?.files[0]?.path).toBe("/a/b");
    expect(editsOfEvents(indexedA, empty)).toBe(legacyA);
    expect(editsOfEvents(indexedB, empty)).toBe(legacyB);

    // Fast path returns the original history array without copying when live is empty.
    expect(joinRoundReviewEvents(indexedA, empty)).toBe(indexedA);
  });

  it("uses one complete Codex edit when live start and persisted completion differ", () => {
    const id = "exec-52b8dced-20f5-46ab-b3ce-959531ff4a56";
    const changes = [{ path: "/repo/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-before\n+after\n" }];
    const prompt = event(0, "user_message", { text: "first" });
    const call = event(1, "tool_call", { toolCallId: id, name: "fileChange" });
    const result = event(2, "tool_result", { toolCallId: id, output: "completed", changes, isError: false });
    const live = [
      { ...call, seq: 91, ts: "2026-10-01T09:59:59.999Z", event: { ...call.event, data: { ...call.event.data as object, input: { changes: [] } } } },
      { ...result, seq: 92, ts: "2026-10-01T10:00:00.012Z" },
    ];
    const joined = joinRoundReviewEvents([prompt, call, result], live);
    expect(joined).toEqual([prompt, call, result]);
    expect(sessionEdits(joined).turns[0]).toMatchObject({ added: 1, removed: 1 });
    expect(joinRoundReviewEvents([prompt, call], live)).toContain(live[0]);
  });
  it("retains loaded edits and full prompts when navigating away while stripping unrelated tool output", () => {
    const loaded = [event(0, "user_message", { text: "the full prompt" }), ...edit(1, "a"),
      event(3, "tool_call", { toolCallId: "read", name: "Read", input: "x".repeat(10000) }),
      event(4, "tool_result", { toolCallId: "read", output: "x".repeat(10000) })];
    const first = mergeRoundReviewEvents([], loaded, [], "s");
    const next = mergeRoundReviewEvents(first, [event(0, "user_message", { text: "the full" }), event(10, "user_message", { text: "next" })], [], "s");
    expect(sessionEdits(next).turns[0]?.files[0]?.path).toBe("/a/a");
    expect(sessionEdits(next).turns[0]?.prompt).toBe("the full prompt");
    expect(JSON.stringify(next)).not.toContain("xxxxxxxx");
    expect(mergeRoundReviewEvents(next, [], [], "s")).toBe(next);
  });
  it("adds current live edits even without a mounted chat and deduplicates replay", () => {
    const history = mergeRoundReviewEvents([], [event(0, "user_message", { text: "first" }), ...edit(1, "a")], [], "s");
    const live = [event(100, "user_message", { text: "first" }), ...edit(101, "a"), event(103, "user_message", { text: "second" }), ...edit(104, "b")];
    const joined = joinRoundReviewEvents(history, live);
    expect(sessionEdits(joined).turns.map((turn) => turn.files[0]?.path)).toEqual(["/a/a", "/a/b"]);
  });
  it("preserves non-edit pairing records for reused tool IDs", () => {
    const loaded = [event(0, "user_message", { text: "first" }), event(1, "tool_call", { toolCallId: "reuse", name: "Read", input: "large" }),
      ...edit(2, "reuse"), event(4, "tool_result", { toolCallId: "reuse", output: "done" })];
    const review = sessionEdits(mergeRoundReviewEvents([], loaded, [], "s"));
    expect(review.byToolCall.get("reuse#2")?.[0]?.status).toBe("applied");
  });

  it("does not suppress a fresh edit that reuses a read ID and timestamp", () => {
    const history = mergeRoundReviewEvents([], [event(0, "user_message", { text: "first" }),
      event(1, "tool_call", { toolCallId: "reuse", name: "Read", input: {} }), event(2, "tool_result", { toolCallId: "reuse", output: "done" })], [], "s");
    const joined = joinRoundReviewEvents(history, [event(100, "user_message", { text: "first" }), ...edit(101, "reuse")]);
    expect(sessionEdits(joined).turns[0]?.files[0]?.path).toBe("/a/reuse");
  });

  it("places unindexed live edits before the next indexed prompt when timestamps tie", () => {
    const history = [event(0, "user_message", { text: "first" }), event(10, "user_message", { text: "second" })];
    const live = [event(100, "user_message", { text: "first" }), ...edit(101, "a"), event(103, "user_message", { text: "second" })];
    expect(sessionEdits(joinRoundReviewEvents(history, live)).turns[0]?.prompt).toBe("first");
    const local = editsOfRoundEvents(history, live);
    expect(local.turnByPromptIndex.get(0)?.files[0]?.path).toBe("/a/a");
    expect(local.turnByPromptIndex.has(1)).toBe(false);
  });

  it("removes retained edits and prompts for rounds pruned by a rewind", () => {
    const first = event(0, "user_message", { text: "first" });
    const old = mergeRoundReviewEvents([], [first, ...edit(1, "a"), event(10, "user_message", { text: "abandoned" }), ...edit(11, "b")], [], "s");
    const summary = { id: "r", head: first, tail: first, prompt: first, startedAt: ts, endedAt: ts, toolCalls: 1, complete: true, truncated: false };
    const pruned = mergeRoundReviewEvents(old, [], [summary], "s");
    expect(sessionEdits(pruned).turns.map((turn) => turn.files[0]?.path)).toEqual(["/a/a"]);
    expect(JSON.stringify(pruned)).not.toContain("abandoned");
  });

  it("assigns an unanchored live suffix to the latest tied prompt", () => {
    const prompt = event(0, "user_message", { text: "first" });
    prompt.ts = "2026-10-01T09:59:00.000Z";
    const history = [prompt, ...edit(1, "a"), event(10, "user_message", { text: "second" })];
    const edits = sessionEdits(joinRoundReviewEvents(history, edit(100, "b")));
    expect(edits.turns[1]?.prompt).toBe("second");
    expect(edits.turns[1]?.files[0]?.path).toBe("/a/b");
  });

  it("invalidates removed work under a retained prompt when its revision changes", () => {
    const prompt = event(0, "user_message", { text: "first" });
    const round = { id: "r", revision: "before", head: prompt, tail: prompt, prompt, startedAt: ts, endedAt: ts, toolCalls: 1, complete: true, truncated: false };
    const old = mergeRoundReviewEvents([], [prompt, ...edit(1, "a")], [round], "s");
    const appended = mergeRoundReviewEvents(old, [], [{ ...round, toolCalls: 2 }], "s");
    expect(sessionEdits(appended).turns).toHaveLength(1);
    const rewound = mergeRoundReviewEvents(appended, [], [{ ...round, revision: "after" }], "s");
    expect(sessionEdits(rewound).turns).toHaveLength(0);
  });
});
