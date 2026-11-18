import { describe, expect, it } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { joinSessionSubagents } from "../../hooks/useSessionSubagents.js";
import {
  MAX_REMEMBERED_SECTIONS,
  SUMMARY_CARD_BREAKPOINT_PX,
  SUMMARY_CARD_CENTERED_BREAKPOINT_PX,
  loadSummaryCardPrefs,
  loadSummaryCardSections,
  loadSummarySubagents,
  rememberSectionFold,
  sessionOutputs,
  subagentGroups,
  summaryCardMode,
  summaryCardLayout,
  summarySubagents,
  type SummarySubagent,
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
  it("centers the group before the right margin alone can hold the card", () => {
    expect(summaryCardLayout(1143, 1)).toBe("popover");
    expect(summaryCardLayout(1144, 1)).toBe("grouped");
    expect(summaryCardLayout(SUMMARY_CARD_CENTERED_BREAKPOINT_PX - 1, 1)).toBe("grouped");
    expect(summaryCardLayout(SUMMARY_CARD_CENTERED_BREAKPOINT_PX, 1)).toBe("centered");
    expect(summaryCardLayout(2000, 2)).toBe("popover");
  });
  it("is wide only for a panel of its own at or above the breakpoint", () => {
    expect(summaryCardMode(SUMMARY_CARD_BREAKPOINT_PX, 1)).toBe("wide");
    expect(summaryCardMode(SUMMARY_CARD_BREAKPOINT_PX - 1, 1)).toBe("narrow");
    // Multi-panel mode: every pane is narrow, however wide it is.
    expect(summaryCardMode(1600, 2)).toBe("narrow");
    // Not yet measured.
    expect(summaryCardMode(0, 0)).toBe("narrow");
    // Content is not an input (#1063): an empty chat's card pins like any other.
    expect(summaryCardMode.length).toBe(2);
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

  it("says cancelled, and leaves a running child's activity to the card's own live readout", () => {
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
    expect(rows[0]!.activity).toBeUndefined();
  });
});

/** One row as the card gets it, with only the fields the grouping reads spelled out. */
function subagentRow(index: number, status: SummarySubagent["status"]) {
  return { key: `k${index}`, name: `agent ${index}`, status };
}

/**
 * The Subagents section's three states (#1077).
 *
 * Table-tested rather than read off the component, which is what the rest of this module does and
 * for the same reason: "why is this row on the card" belongs in a test, and a live list that
 * re-groups as agents start and finish is exactly where an off-by-one in a count stops being
 * obvious on screen. The numbers are the owner's own scenarios.
 */
describe("subagentGroups", () => {
  const runningOf = (n: number, offset = 0) =>
    Array.from({ length: n }, (_, i) => subagentRow(offset + i, "running"));
  const doneOf = (n: number, offset = 0) =>
    Array.from({ length: n }, (_, i) => subagentRow(offset + i, "done"));

  it("shows every running agent, and no control, when there are five or fewer", () => {
    const groups = subagentGroups(runningOf(4), "default");
    expect(groups.running).toHaveLength(4);
    expect(groups.done).toEqual([]);
    expect(groups.moreRunning).toBeUndefined();
    expect(groups.moreDone).toBeUndefined();
    expect(groups.unfolded).toBe(false);
  });

  it("folds to five running agents and names the two it is not showing", () => {
    const groups = subagentGroups([...runningOf(7), ...doneOf(3, 100)], "default");
    expect(groups.running.map((row) => row.name)).toEqual(["agent 0", "agent 1", "agent 2", "agent 3", "agent 4"]);
    // A turn that fanned out past the page is the case the owner named, so the completed group is
    // not drawn at all while more than a page is running.
    expect(groups.done).toEqual([]);
    expect(groups.moreRunning).toBe(2);
    expect(groups.moreDone).toBeUndefined();
    expect(groups.unfolded).toBe(false);
  });

  it("unfolds every running agent and then offers the completed ones", () => {
    const groups = subagentGroups([...runningOf(7), ...doneOf(30, 100)], "allRunning");
    expect(groups.running).toHaveLength(7);
    expect(groups.done).toHaveLength(5);
    expect(groups.moreRunning).toBeUndefined();
    expect(groups.moreDone).toBe(25);
    expect(groups.next).toBe("all");
    expect(groups.unfolded).toBe(true);
  });

  it("draws every agent in the third state, running and completed together", () => {
    const groups = subagentGroups([...runningOf(7), ...doneOf(30, 100)], "all");
    expect(groups.running).toHaveLength(7);
    expect(groups.done).toHaveLength(30);
    expect(groups.moreRunning).toBeUndefined();
    expect(groups.moreDone).toBeUndefined();
    expect(groups.next).toBeUndefined();
    expect(groups.unfolded).toBe(true);
  });

  it("reaches the third state from the first, when five or fewer are running", () => {
    const groups = subagentGroups([...runningOf(2), ...doneOf(30, 100)], "default");
    expect(groups.running).toHaveLength(2);
    expect(groups.done).toHaveLength(5);
    expect(groups.moreDone).toBe(25);
    // Straight to `all`: there is nothing left to reveal in the running group, so an intermediate
    // state would draw the same rows under a control that had already done its job.
    expect(groups.next).toBe("all");
  });

  it("re-counts as agents finish, without anything being stored", () => {
    const rows = [...runningOf(7), ...doneOf(30, 100)];
    const before = subagentGroups(rows, "allRunning");
    expect([before.running.length, before.done.length, before.moreDone]).toEqual([7, 5, 25]);

    // One of the seven ends: the *same* row, with its status changed - which is what the roster
    // hands over when a delegation completes. It moves groups, and both counts follow on the same
    // render because neither is cached.
    const finished = rows.map((row, index) => (index === 0 ? { ...row, status: "done" as const } : row));
    const after = subagentGroups(finished, "allRunning");
    // The running group loses one and the completed group gains it, which is what the control's
    // count reports: it is the total's shortfall, not the page's.
    expect([after.running.length, after.done.length, after.moreDone]).toEqual([6, 5, 26]);
  });

  it("moves a state that has been emptied back to the default on its own", () => {
    // The reader unfolded `allRunning`; every agent has since finished, so the state that was
    // reached from a fan-out of seven now has nothing to show. The honest answer is the default.
    const rows = [...runningOf(7), ...doneOf(3, 100)];
    const unfolded = subagentGroups(rows, "allRunning");
    expect(unfolded.moreDone).toBeUndefined();

    const allDone = rows.map((row) => ({ ...row, status: "done" as const }));
    const after = subagentGroups(allDone, "allRunning");
    expect(after.running).toEqual([]);
    // The completed group is drawn a page at a time and the control names the shortfall: all ten
    // rows are done, five are shown, five more. Nothing about the stored state changed; only the
    // rows underneath it did.
    expect(after.done).toHaveLength(5);
    expect(after.moreDone).toBe(5);
    expect(after.unfolded).toBe(false);
  });

  it("counts failed and cancelled agents as completed", () => {
    const rows = [
      ...runningOf(1),
      subagentRow(100, "done"),
      subagentRow(101, "failed"),
      subagentRow(102, "cancelled"),
    ];
    const groups = subagentGroups(rows, "all");
    expect(groups.running).toHaveLength(1);
    expect(groups.done.map((row) => row.status)).toEqual(["done", "failed", "cancelled"]);
    expect(groups.moreDone).toBeUndefined();
  });

  it("falls back to the default state when the stored one has nothing left to reveal", () => {
    // Every session gets here eventually: the reader unfolded a fan-out, the agents finished.
    const groups = subagentGroups(runningOf(3), "allRunning");
    expect(groups.running).toHaveLength(3);
    expect(groups.moreRunning).toBeUndefined();
  });

  it("draws every row of a wide fan-out in the third state, rather than a capped subset", () => {
    /*
      **No row cap, and that is the correction of an earlier revision.** A cap would leave the
      counts on the two controls lying: with 250 completed agents the default promises "245 more",
      and a cap at 200 would reveal 195 and then withdraw the control, putting fifty agents
      permanently out of reach behind a number that said they were there. The owner's bound is
      "scrollable" - the card's own scroll region - which is where the height is actually handled.
    */
    const many = [...runningOf(250), ...doneOf(250, 1000)];
    const groups = subagentGroups(many, "all");
    expect(groups.running).toHaveLength(250);
    expect(groups.done).toHaveLength(250);
    expect(groups.unfolded).toBe(true);
  });

  it("draws an empty section's own empty state, not a control", () => {
    const groups = subagentGroups([], "default");
    expect(groups.running).toEqual([]);
    expect(groups.done).toEqual([]);
    expect(groups.moreRunning).toBeUndefined();
    expect(groups.moreDone).toBeUndefined();
  });
});

describe("the Subagents view's stored form", () => {
  it("keeps the two unfolded states and drops everything else", () => {
    expect(loadSummarySubagents(undefined)).toEqual({});
    expect(loadSummarySubagents(["all"])).toEqual({});
    expect(loadSummarySubagents({ s1: "all", s2: "allRunning", s3: "default" })).toEqual({ s1: "all", s2: "allRunning" });
    // `default` is the absence of an entry, so a hand-edited document cannot pin one.
    expect(loadSummarySubagents({ s3: "default", s4: 7, s5: null })).toEqual({});
  });
});

describe("the folded-sections document", () => {
  it("keeps only ids that are still sections, and only literal `true`", () => {
    expect(loadSummaryCardSections(undefined)).toEqual({});
    expect(loadSummaryCardSections("plan")).toEqual({});
    expect(loadSummaryCardSections({ plan: true, outputs: true })).toEqual({ plan: true, outputs: true });
    // A section that was renamed or removed takes its entry with it rather than lingering for ever -
    // which is now what happens to the built-in git ids: git is the `cadre.git-panel` plugin's
    // section, and a fold an older build stored for `git` or `git-*` is dropped on load.
    expect(loadSummaryCardSections({ "git": true, "git-commits": true, "old-section": true, plan: "yes" })).toEqual({});
  });
});

/**
 * The fold map's cap and its validator (#1077), each the answer to a defect an outside review found.
 */
describe("the folded-sections cap", () => {
  const pluginIds = (n: number) => Array.from({ length: n }, (_, i) => `acme.p${i}:sec`);

  it("never evicts a built-in fold, however many plugin folds follow it", () => {
    // An early `plan` fold, then more plugin folds than the cap holds. Trimming by recency alone
    // dropped `plan` - a fold the reader uses every day - on the next launch.
    let map = rememberSectionFold({}, "plan", true);
    for (const id of pluginIds(MAX_REMEMBERED_SECTIONS + 20)) map = rememberSectionFold(map, id, true);
    expect(map.plan).toBe(true);
    // And the plugin entries are the ones bounded: the oldest twenty went.
    const plugins = Object.keys(map).filter((id) => id.includes(":"));
    expect(plugins).toHaveLength(MAX_REMEMBERED_SECTIONS);
    expect(map["acme.p0:sec"]).toBeUndefined();
    expect(map[`acme.p${MAX_REMEMBERED_SECTIONS + 19}:sec`]).toBe(true);
  });

  it("applies the cap on the way in, too, so a document already over it is bounded", () => {
    const raw: Record<string, boolean> = { plan: true };
    for (const id of pluginIds(MAX_REMEMBERED_SECTIONS + 5)) raw[id] = true;
    const loaded = loadSummaryCardSections(raw);
    expect(loaded.plan).toBe(true);
    expect(Object.keys(loaded).filter((id) => id.includes(":"))).toHaveLength(MAX_REMEMBERED_SECTIONS);
  });

  it("returns the same map when the fold would change nothing", () => {
    const map = rememberSectionFold({}, "plan", true);
    expect(rememberSectionFold(map, "plan", true)).toBe(map);
    expect(rememberSectionFold(map, "outputs", false)).toBe(map);
  });

  it("refuses a key carrying the snapshot separator, so it cannot split into two folds", () => {
    // The card reads the fold set as one string joined by NUL; a stored NUL would come back out as
    // two members - losing the real key and folding `plan`, which nobody touched.
    expect(loadSummaryCardSections({ "p:c\u0000plan": true })).toEqual({});
    expect(loadSummaryCardSections({ "p:c\u0007": true })).toEqual({});
    // A real plugin id is still kept.
    expect(loadSummaryCardSections({ "acme.notes:acme.notes.commits": true })).toEqual({
      "acme.notes:acme.notes.commits": true,
    });
  });
});
