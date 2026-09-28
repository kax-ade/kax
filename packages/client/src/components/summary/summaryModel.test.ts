import { describe, expect, it } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { joinSessionSubagents } from "../../hooks/useSessionSubagents.js";
import {
  SUMMARY_CARD_BREAKPOINT_PX,
  loadSummaryCardPrefs,
  sessionOutputs,
  summaryCardMode,
  summarySubagents,
} from "./summaryModel.js";

/** The runs `useSessionSubagents` would hand the card, for these events and roster. */
function runsOf(events: readonly SessionEventMsg[], roster: readonly SessionSummary[] = []) {
  return joinSessionSubagents("s", events, roster, new Map());
}

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq, ts: `2026-09-28T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}

function call(seq: number, id: string, name: string, input: unknown): SessionEventMsg {
  return evt(seq, "tool_call", { toolCallId: id, name, input });
}

function result(seq: number, id: string, extra: Record<string, unknown> = {}): SessionEventMsg {
  return evt(seq, "tool_result", { toolCallId: id, output: "ok", ...extra });
}

function child(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m", vendor: "claude", cwd: "/repo", name: "", status: "running",
    startedAt: "2026-09-28T09:00:00Z", lastSeq: -1, state: "dead", parentSessionId: "s", ...extra,
  };
}

describe("summaryCardMode", () => {
  it("is wide only for a panel of its own at or above the breakpoint", () => {
    expect(summaryCardMode(SUMMARY_CARD_BREAKPOINT_PX, 1)).toBe("wide");
    expect(summaryCardMode(SUMMARY_CARD_BREAKPOINT_PX - 1, 1)).toBe("narrow");
    // Multi-panel mode: every pane is narrow, however wide it is.
    expect(summaryCardMode(1600, 2)).toBe("narrow");
    // Not yet measured.
    expect(summaryCardMode(0, 0)).toBe("narrow");
    // Nothing to summarise: never pinned, however wide.
    expect(summaryCardMode(1600, 1, false)).toBe("narrow");
  });
});

describe("loadSummaryCardPrefs", () => {
  it("takes the default for anything that is not a boolean, per mode", () => {
    expect(loadSummaryCardPrefs(undefined)).toEqual({ wide: true, narrow: false });
    expect(loadSummaryCardPrefs({ wide: false })).toEqual({ wide: false, narrow: false });
    expect(loadSummaryCardPrefs({ wide: "false", narrow: 1 })).toEqual({ wide: true, narrow: false });
  });
});

describe("sessionOutputs", () => {
  it("lists the files Claude wrote or edited, newest first, each once, with the diff model's counts", () => {
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "go" }),
      call(2, "a", "Write", { file_path: "/repo/src/a.ts", content: "one\ntwo\n" }),
      result(3, "a"),
      call(4, "b", "Edit", { file_path: "/repo/src/b.ts", old_string: "x", new_string: "y\nz" }),
      result(5, "b"),
      evt(6, "user_message", { text: "again" }),
      call(7, "c", "MultiEdit", { file_path: "/repo/src/a.ts", edits: [{ old_string: "one", new_string: "1" }] }),
      result(8, "c"),
    ]);
    expect(outputs.map((output) => output.path)).toEqual(["/repo/src/a.ts", "/repo/src/b.ts"]);
    expect(outputs.map((output) => output.name)).toEqual(["a.ts", "b.ts"]);
    const edited = outputs[1]!;
    expect([edited.added, edited.removed]).toEqual([2, 1]);
  });

  it("counts a call only once it has come back without an error", () => {
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "go" }),
      call(2, "a", "Write", { file_path: "/repo/in-flight.ts", content: "x" }),
      call(3, "b", "Write", { file_path: "/repo/refused.ts", content: "x" }),
      result(4, "b", { isError: true }),
      call(5, "c", "Read", { file_path: "/repo/read-only.ts" }),
      result(6, "c"),
    ]);
    expect(outputs).toEqual([]);
  });

  it("marks images by extension", () => {
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "go" }),
      call(2, "a", "Write", { file_path: "/repo/chart.PNG", content: "" }),
      result(3, "a"),
    ]);
    expect(outputs.map((output) => [output.name, output.image])).toEqual([["chart.PNG", true]]);
  });

  it("lists a generated image ahead of the edited files, once", () => {
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "draw" }),
      call(2, "e", "Edit", { file_path: "/repo/a.ts", old_string: "a", new_string: "b" }),
      result(3, "e"),
      call(4, "g", "image_generation", { prompt: "a chart" }),
      result(5, "g", { output: "/repo/out/chart.png" }),
      call(6, "g2", "image_generation", { prompt: "failed" }),
      result(7, "g2", { output: "/repo/out/never.png", isError: true }),
    ]);
    expect(outputs.map((output) => [output.path, output.image])).toEqual([
      ["/repo/out/chart.png", true],
      ["/repo/a.ts", false],
    ]);
  });

  it("leaves out a file a later turn deleted, and counts a file across the whole session", () => {
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "one" }),
      call(2, "a", "Write", { file_path: "/repo/tmp.ts", content: "x\n" }),
      result(3, "a"),
      call(4, "b", "Edit", { file_path: "/repo/kept.ts", old_string: "a", new_string: "b" }),
      result(5, "b"),
      evt(6, "user_message", { text: "two" }),
      call(7, "p", "apply_patch", { input: "*** Begin Patch\n*** Delete File: /repo/tmp.ts\n*** End Patch" }),
      result(8, "p"),
      call(9, "c", "Edit", { file_path: "/repo/kept.ts", old_string: "c", new_string: "d" }),
      result(10, "c"),
    ]);
    expect(outputs.map((output) => [output.path, output.added, output.removed])).toEqual([["/repo/kept.ts", 2, 2]]);
  });

  it("reads a Codex patch's added and updated files, and leaves out a deleted one", () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: /repo/src/new.ts",
      "+export {};",
      "*** Update File: /repo/src/kept.ts",
      "@@",
      "-a",
      "+b",
      "*** Delete File: /repo/src/gone.ts",
      "*** End Patch",
    ].join("\n");
    const outputs = sessionOutputs([
      evt(1, "user_message", { text: "go" }),
      call(2, "p", "apply_patch", { input: patch }),
      result(3, "p"),
    ]);
    expect(outputs.map((output) => [output.path, output.change]).sort()).toEqual([
      ["/repo/src/kept.ts", "modified"],
      ["/repo/src/new.ts", "added"],
    ]);
  });
});

describe("summarySubagents", () => {
  it("keeps a failure across the next prompt when read off the session-wide board", () => {
    const later = [
      evt(1, "user_message", { text: "go" }),
      call(2, "toolu_f", "Agent", { description: "Try the thing" }),
      result(3, "toolu_f", { isError: true, agentId: "fff" }),
      evt(4, "user_message", { text: "and now?" }),
    ];
    const rows = summarySubagents(runsOf(later, [child("agent-fff")]), [{ session: child("agent-fff"), title: "the brief" }]);
    expect(rows.map((row) => [row.name, row.status, row.sessionId])).toEqual([["Try the thing", "failed", "agent-fff"]]);
    expect(rows[0]!.endedAt).toBe("2026-09-28T10:00:03Z");
  });

  it("lists running work first, so it never folds away behind the overflow", () => {
    const events = [
      ...Array.from({ length: 5 }, (_, index) => [
        call(index * 2 + 1, `d${index}`, "Agent", { description: `done ${index}` }),
        result(index * 2 + 2, `d${index}`),
      ]).flat(),
      call(20, "r", "Agent", { description: "still going" }),
    ];
    const rows = summarySubagents(runsOf(events), []);
    expect(rows[0]!.name).toBe("still going");
    expect(rows.slice(1).map((row) => row.name)).toEqual(["done 0", "done 1", "done 2", "done 3", "done 4"]);
  });

  const events = [
    evt(1, "user_message", { text: "fan out" }),
    call(2, "toolu_a", "Agent", { description: "Refactor the tests" }),
    call(3, "toolu_b", "Agent", { description: "Write the migration" }),
    result(4, "toolu_b", { agentId: "bbb" }),
  ];

  it("keeps each delegation's status and times, and joins it to its child", () => {
    const rows = summarySubagents(runsOf(events, [child("agent-bbb")]), [
      { session: child("agent-bbb"), title: "the brief of bbb" },
    ]);
    expect(rows.map((row) => [row.name, row.status, row.sessionId])).toEqual([
      ["Refactor the tests", "running", undefined],
      ["Write the migration", "done", "agent-bbb"],
    ]);
    expect(rows[1]!.endedAt).toBe("2026-09-28T10:00:04Z");
  });

  it("adds, as done, a roster child that no delegation in the loaded transcript names", () => {
    const later = [...events, evt(5, "user_message", { text: "again" })];
    const roster = [child("agent-bbb"), child("agent-old", { startedAt: "2026-09-28T08:00:00Z" })];
    const rows = summarySubagents(runsOf(later, roster), [
      { session: child("agent-bbb"), title: "Write the migration" },
      { session: child("agent-old", { startedAt: "2026-09-28T08:00:00Z" }), title: "An older child" },
    ]);
    // The delegations are session-wide, so the finished one keeps its own row; the older child only
    // the roster knows is added as done. Running first, then the rest oldest first.
    expect(rows.map((row) => [row.name, row.status])).toEqual([
      ["Refactor the tests", "running"],
      ["An older child", "done"],
      ["Write the migration", "done"],
    ]);
  });

  it("says cancelled, and carries a running child's activity from its own transcript", () => {
    const fanned = [
      evt(1, "user_message", { text: "go" }),
      call(2, "toolu_c", "Agent", { description: "Profile it" }),
      result(3, "toolu_c", { isError: true, output: "[Request interrupted by user for tool use]" }),
      call(4, "toolu_r", "Agent", { description: "Read the parser" }),
    ];
    const roster = [child("agent-rrr", { parentToolCallId: "toolu_r" })];
    const childEvents = [evt(1, "tool_call", { toolCallId: "x", name: "Read", input: { file_path: "/repo/parser.ts" } })];
    const runs = joinSessionSubagents("s", fanned, roster, new Map([["agent-rrr", childEvents]]));
    const rows = summarySubagents(runs, roster.map((session) => ({ session, title: "t" })));
    expect(rows.map((row) => [row.name, row.status])).toEqual([["Read the parser", "running"], ["Profile it", "cancelled"]]);
    expect(rows[0]!.activity).toMatch(/^Read .*parser\.ts$/u);
  });
});
