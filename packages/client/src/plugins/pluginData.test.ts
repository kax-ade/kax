/**
 * The curated selector layer: what a plugin may read, and — more of the file — what it may not.
 *
 * The shapes are tested because a plugin codes against them; the *boundaries* are tested because they
 * are the whole security story of the layer. Three classes of case run throughout:
 *
 * - **scope**: a read for a session, project or machine outside the caller's anchors answers nothing,
 *   and never answers with another scope's data;
 * - **identity**: an anchor field in `params` is refused rather than ignored, because an ignored
 *   field is how the next handler forgets to check;
 * - **stability**: two reads over unchanged state return the same array instance, which is what
 *   `useSyncExternalStore`'s `Object.is` comparison requires and what a plugin's poll rides on.
 */

import { describe, expect, it } from "vitest";
import type { PresenceViewer, SessionEventMsg, SessionSummary, WorktreeInfo, WorktreeStatus } from "@cadre/protocol";
import {
  checkPluginDataParams,
  pluginDataScope,
  pluginMachine,
  pluginPresence,
  pluginProjectWorktrees,
  pluginRounds,
  pluginSession,
  pluginSessionRounds,
  pluginSessionVcs,
  pluginSessions,
  pluginSubagents,
  type PluginDataSource,
} from "./pluginData.js";

const MACHINE = "m-1";

function session(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: MACHINE,
    vendor: "claude",
    cwd: "/repo/alpha",
    name: sessionId,
    status: "running",
    startedAt: "2026-09-02T10:00:00Z",
    lastSeq: 3,
    state: "alive",
    ...extra,
  };
}

function worktree(worktreeId: string, extra: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    worktreeId,
    projectId: "p-1",
    ref: "main",
    path: `/repo/${worktreeId}`,
    isPrimary: true,
    status: { state: "clean", changedFiles: 0 },
    ...extra,
  };
}

function state(over: Partial<PluginDataSource> = {}): PluginDataSource {
  return {
    sessions: new Map([["s-1", session("s-1", { projectId: "p-1", worktreeId: "w-1" })]]),
    projects: new Map([["p-1", { projectId: "p-1", machineId: MACHINE, name: "alpha", path: "/repo/alpha" }]]),
    worktrees: new Map<string, readonly WorktreeInfo[]>([["p-1", [worktree("w-1")]]]),
    worktreeStatuses: new Map<string, WorktreeStatus>([["w-1", { state: "dirty", changedFiles: 2, ahead: 1, behind: 0 }]]),
    worktreeFiles: new Map([["w-1", [{ path: "a.ts", status: "modified" }]]]),
    machines: new Map([[MACHINE, { name: "laptop", online: true, capabilities: ["claude"], pathStyle: "posix" }]]),
    presence: new Map<string, readonly PresenceViewer[]>(),
    turns: new Map(),
    transcripts: new Map<string, readonly SessionEventMsg[]>(),
    ...over,
  };
}

const atMachine = { machineId: MACHINE };
const atSession = { machineId: MACHINE, sessionId: "s-1", workspacePath: "/repo/alpha" };

describe("pluginDataScope", () => {
  it("reads the level off the anchor chain, and refuses a broken one", () => {
    expect(pluginDataScope({})).toBe("app");
    expect(pluginDataScope(atMachine)).toBe("machine");
    expect(pluginDataScope({ machineId: MACHINE, workspacePath: "/repo/alpha" })).toBe("project");
    expect(pluginDataScope(atSession)).toBe("session");
    // A link without its machine is broken, not a shallower level.
    expect(pluginDataScope({ sessionId: "s-1" })).toBeUndefined();
  });

  it("refuses anchors naming a connection that is not the active one", () => {
    expect(pluginDataScope({ ...atSession, contextId: "local" }, "local")).toBe("session");
    expect(pluginDataScope({ ...atSession, contextId: "relay-a" }, "local")).toBeUndefined();
    // Absent is not a mismatch: every caller that does not know a context passes nothing.
    expect(pluginDataScope(atSession, "local")).toBe("session");
  });

  it("reads a context-bound pane's own context as its own, not as a mismatch", () => {
    // The regression this pins: a real pane's identity carries `contextId` (`pluginPane.tsx`), so a
    // selector that checked against a context nobody passed refused *every* live pane. The source
    // carries it instead.
    const source = state({ activeContextId: "local" });
    expect(pluginSession(source, { ...atSession, contextId: "local" }, "s-1")?.sessionId).toBe("s-1");
    expect(pluginSessions(source, { ...atSession, contextId: "local" })).toHaveLength(1);
    expect(pluginMachine(source, { ...atMachine, contextId: "local" })).toBeDefined();
    // ...and another connection's anchors are still refused.
    expect(pluginSession(source, { ...atSession, contextId: "relay-a" }, "s-1")).toBeUndefined();
    expect(pluginSessions(source, { ...atSession, contextId: "relay-a" })).toEqual([]);
  });

  it("refuses a context-bound read when the source names no context at all", () => {
    // An archive render has no store and no context. A pane claiming one is not "the same".
    expect(pluginSession(state(), { ...atSession, contextId: "local" }, "s-1")).toBeUndefined();
  });
});

describe("checkPluginDataParams", () => {
  it("refuses an anchor field in params that disagrees with the identity", () => {
    expect(checkPluginDataParams({ machineId: "m-2" }, atMachine)).toMatch(/machineId/);
    expect(checkPluginDataParams({ sessionId: "s-9" }, atSession)).toMatch(/sessionId/);
    expect(checkPluginDataParams({ workspacePath: "/elsewhere" }, atSession)).toMatch(/workspacePath/);
    expect(checkPluginDataParams({ contextId: "relay-a" }, atSession)).toMatch(/contextId/);
  });

  it("accepts the identity's own values — the refusal is about disagreement, not about the field", () => {
    expect(checkPluginDataParams({ machineId: MACHINE, sessionId: "s-1" }, atSession)).toBeUndefined();
  });

  it("accepts plugin fields, which is what a well-formed call actually sends", () => {
    expect(checkPluginDataParams({ path: "src/a.ts", cursor: "abc", target: "commit:deadbeef" }, atSession)).toBeUndefined();
    expect(checkPluginDataParams(undefined, atSession)).toBeUndefined();
    expect(checkPluginDataParams("text", atSession)).toBeUndefined();
    expect(checkPluginDataParams([1, 2], atSession)).toBeUndefined();
  });

  it("inspects an array's named properties rather than waving it through", () => {
    // An array is an object: an `Array.isArray` early return is a hole in the one rule this
    // function states, and an anchor is exactly the thing that must not be smuggled past it.
    expect(checkPluginDataParams(Object.assign([], { machineId: "m-2" }), atMachine)).toMatch(/machineId/);
    // A plain array with no named anchors is still fine — the method's own shape check refuses it.
    expect(checkPluginDataParams(["a", "b"], atMachine)).toBeUndefined();
  });

  it("refuses any wrong value, including one of the wrong type", () => {
    expect(checkPluginDataParams({ machineId: 7 }, atMachine)).toMatch(/machineId/);
    // `null` is refused rather than read as "absent": a `null` that meant "absent" and one that
    // meant "unset this" are indistinguishable, and the safe reading of an ambiguous anchor is a
    // refusal.
    expect(checkPluginDataParams({ sessionId: null }, atSession)).toMatch(/sessionId/);
  });
});

describe("pluginSession / pluginSessions", () => {
  it("answers for a session inside the caller's scope", () => {
    const found = pluginSession(state(), atSession, "s-1");
    expect(found?.sessionId).toBe("s-1");
    expect(found?.name).toBe("s-1");
    expect(found?.projectId).toBe("p-1");
  });

  it("never answers with another session's data", () => {
    const source = state({ sessions: new Map([["s-2", session("s-2")]]) });
    expect(pluginSession(source, atSession, "s-2")).toBeUndefined();
    expect(pluginSessions(source, atSession)).toEqual([]);
  });

  it("refuses a session on another machine, even at the same session id", () => {
    const source = state({ sessions: new Map([["s-1", session("s-1", { machineId: "m-2" })]]) });
    expect(pluginSession(source, atSession, "s-1")).toBeUndefined();
  });

  it("narrows a project-scoped read to that directory, and a machine-scoped one to that machine", () => {
    const source = state({
      sessions: new Map([
        ["s-1", session("s-1", { cwd: "/repo/alpha" })],
        ["s-2", session("s-2", { cwd: "/repo/beta" })],
        ["s-3", session("s-3", { cwd: "/repo/alpha", machineId: "m-2" })],
      ]),
    });
    const project = pluginSessions(source, { machineId: MACHINE, workspacePath: "/repo/alpha" });
    expect(project.map((s) => s.sessionId)).toEqual(["s-1"]);
    const machine = pluginSessions(source, atMachine);
    expect(machine.map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
  });

  it("keeps subagents out of the session list, and never lists them as chats", () => {
    const source = state({
      sessions: new Map([
        ["s-1", session("s-1")],
        ["s-child", session("s-child", { parentSessionId: "s-1", parentToolCallId: "toolu_1" })],
      ]),
    });
    expect(pluginSessions(source, atMachine).map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("gives the same array instance back while the state has not changed", () => {
    const source = state();
    expect(pluginSessions(source, atMachine)).toBe(pluginSessions(source, atMachine));
    // A different scope is a different answer, not the same cached one.
    expect(pluginSessions(source, atMachine)).not.toBe(pluginSessions(source, atSession));
    // A replaced roster is a new answer, which is what makes the memo safe rather than stale.
    const next = state({ sessions: new Map([...source.sessions]) });
    expect(pluginSessions(next, atMachine)).not.toBe(pluginSessions(source, atMachine));
  });
});

describe("pluginSubagents", () => {
  const child = session("s-child", { parentSessionId: "s-1", parentToolCallId: "toolu_1" });

  it("joins a child's row to the live fold by the parent's spawning call", () => {
    const source = state({
      sessions: new Map([["s-1", session("s-1")], [child.sessionId, child]]),
      transcripts: new Map([
        ["s-1", [{
          type: "session.event",
          sessionId: "s-1",
          seq: 4,
          ts: "2026-09-02T10:02:00Z",
          event: { kind: "subagent", data: { subagentId: "a-1", toolCallId: "toolu_1", status: "running", agentType: "Explore", description: "find the router", lastToolName: "Grep" } },
        } as SessionEventMsg]],
      ]),
    });
    const list = pluginSubagents(source, atSession, "s-1");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sessionId: "s-child", status: "running", agentType: "Explore", activity: "Grep", description: "find the router" });
  });

  it("answers nothing when the parent itself is out of scope", () => {
    const source = state({ sessions: new Map([["s-child", child]]) });
    expect(pluginSubagents(source, atSession, "s-1")).toEqual([]);
  });

  it("carries the vendor's stop and background flags, so a pane does not draw a control the vendor would refuse", () => {
    /*
      A display decides *controls* from these, and nothing else in the projection answers them:
      `status: "running"` says an agent is working, not that stopping it would be accepted — a
      running agent the vendor will not stop is the ordinary case. The host's own subagent header
      reads the same two fields off the same fold (`SubagentHeader.tsx`'s `subagentControls`), so a
      pane with `sessions.subagents` alone could not draw that row and would offer a dead button.
    */
    const source = state({
      sessions: new Map([["s-1", session("s-1")], [child.sessionId, child]]),
      transcripts: new Map([
        ["s-1", [{
          type: "session.event",
          sessionId: "s-1",
          seq: 4,
          ts: "2026-09-02T10:02:00Z",
          event: { kind: "subagent", data: { subagentId: "a-1", toolCallId: "toolu_1", status: "running", canStop: true, canBackground: false } },
        } as SessionEventMsg]],
      ]),
    });
    const live = pluginSubagents(source, atSession, "s-1")[0];
    expect(live?.canStop).toBe(true);
    // `false` is carried rather than folded into absence: the vendor said "not in the background",
    // which is a different statement from "no snapshot said anything".
    expect(live?.canBackground).toBe(false);
  });

  it("leaves both flags absent when no snapshot carried them, rather than reporting them as `false`", () => {
    // A row with no live fold at all: absence is "not told", so a pane renders no control — the same
    // reading the host takes for `undefined`. Reporting `false` here would be a claim no one made.
    const source = state({ sessions: new Map([["s-1", session("s-1")], [child.sessionId, child]]) });
    const bare = pluginSubagents(source, atSession, "s-1")[0];
    expect(bare).toBeDefined();
    expect(bare && "canStop" in bare).toBe(false);
    expect(bare && "canBackground" in bare).toBe(false);
  });

  it("answers with the row alone when the parent's transcript holds no live report", () => {
    const source = state({ sessions: new Map([["s-1", session("s-1")], [child.sessionId, child]]) });
    const list = pluginSubagents(source, atSession, "s-1");
    expect(list.map((entry) => entry.sessionId)).toEqual(["s-child"]);
    expect(list[0]?.activity).toBeUndefined();
  });

  it("follows a new transcript for the same roster, rather than serving the stale fold", () => {
    // The bug this pins: a fold cached on the sessions map alone keeps reporting "Grep" after the
    // agent's next tool call lands, because the roster did not change — and for a running agent the
    // transcript changes every few seconds, which is exactly what the reader is watching.
    const sessions = new Map([["s-1", session("s-1")], [child.sessionId, child]]);
    const report = (name: string): SessionEventMsg => ({
      type: "session.event",
      sessionId: "s-1",
      seq: 4,
      ts: "2026-09-02T10:02:00Z",
      event: { kind: "subagent", data: { subagentId: "a-1", toolCallId: "toolu_1", status: "running", lastToolName: name } },
    } as SessionEventMsg);
    const first = state({ sessions, transcripts: new Map([["s-1", [report("Grep")]]]) });
    expect(pluginSubagents(first, atSession, "s-1")[0]?.activity).toBe("Grep");
    const next = state({ sessions, transcripts: new Map([["s-1", [report("Edit")]]]) });
    expect(pluginSubagents(next, atSession, "s-1")[0]?.activity).toBe("Edit");
    // ...and the same inputs still give the same instance back.
    expect(pluginSubagents(next, atSession, "s-1")).toBe(pluginSubagents(next, atSession, "s-1"));
  });
});

describe("pluginRounds", () => {
  const ev = (seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts: string): SessionEventMsg =>
    ({ type: "session.event", sessionId: "s-1", seq, ts, event: { kind, data } });

  it("splits the events at each human turn", () => {
    const rounds = pluginRounds([
      ev(0, "user_message", { text: "fix the router" }, "2026-09-02T10:00:00Z"),
      ev(1, "tool_call", { name: "Read" }, "2026-09-02T10:00:05Z"),
      ev(2, "assistant_text", { text: "done" }, "2026-09-02T10:00:10Z"),
      ev(3, "user_message", { text: "now the tests" }, "2026-09-02T10:01:00Z"),
      ev(4, "tool_call", { name: "Bash" }, "2026-09-02T10:01:05Z"),
    ]);
    expect(rounds).toHaveLength(2);
    expect(rounds[0]).toMatchObject({ key: "0", prompt: "fix the router", toolCalls: 1, closed: true, startedAt: "2026-09-02T10:00:00Z", endedAt: "2026-09-02T10:00:10Z" });
    expect(rounds[0]?.eventIndexes).toEqual([0, 1, 2]);
    expect(rounds[1]).toMatchObject({ key: "3", prompt: "now the tests", toolCalls: 1, closed: false });
  });

  it("gives events before any prompt a round of their own, so the rounds account for every event", () => {
    const rounds = pluginRounds([
      ev(0, "assistant_text", { text: "…" }, "2026-09-02T10:00:00Z"),
      ev(1, "user_message", { text: "hello" }, "2026-09-02T10:00:01Z"),
    ]);
    // A mirrored transcript attaches mid-conversation, so its first events are the tail of a round
    // whose prompt it never saw. Dropping them would make a pane summing `eventIndexes` account for
    // fewer events than the session holds — and the missing ones are the earliest.
    expect(rounds.map((round) => round.eventIndexes)).toEqual([[0], [1]]);
    expect(rounds[0]?.prompt).toBe("");
    expect(rounds[1]?.prompt).toBe("hello");
  });

  it("collapses and caps the prompt it reports", () => {
    const rounds = pluginRounds([ev(0, "user_message", { text: `  a\n\n  b  ${"x".repeat(400)}` }, "2026-09-02T10:00:00Z")]);
    expect(rounds[0]?.prompt.startsWith("a b ")).toBe(true);
    expect(rounds[0]?.prompt.length).toBe(200);
  });

  it("survives data that is not the shape it expects", () => {
    const rounds = pluginRounds([ev(0, "user_message", null, "2026-09-02T10:00:00Z")]);
    expect(rounds[0]?.prompt).toBe("");
  });

  it("is stable for the same events array", () => {
    const events = [ev(0, "user_message", { text: "hi" }, "2026-09-02T10:00:00Z")];
    expect(pluginRounds(events)).toBe(pluginRounds(events));
  });

  it("answers nothing for a session out of scope", () => {
    const source = state({ transcripts: new Map([["s-9", [ev(0, "user_message", { text: "hi" }, "2026-09-02T10:00:00Z")]]]) });
    expect(pluginSessionRounds(source, atSession, "s-9")).toEqual([]);
  });
});

describe("pluginPresence", () => {
  it("projects the roster and the turn holder", () => {
    const source = state({
      presence: new Map([["s-1", [{ userId: "u-1", name: "ada", role: "owner" as const, verified: true }]]]),
      turns: new Map([["s-1", { holder: { userId: "u-1", name: "ada" }, expiresAt: "2026-09-02T11:00:00Z" }]]),
    });
    expect(pluginPresence(source, atSession, "s-1")).toEqual({
      sessionId: "s-1",
      viewers: [{ userId: "u-1", name: "ada", role: "owner", verified: true }],
      turnHolder: { userId: "u-1", name: "ada" },
      turnExpiresAt: "2026-09-02T11:00:00Z",
    });
  });

  it("reports no holder rather than an empty one", () => {
    expect(pluginPresence(state(), atSession, "s-1")?.turnHolder).toBeNull();
  });

  it("answers nothing for a session out of scope", () => {
    const source = state({ presence: new Map([["s-9", [{ userId: "u-1", name: "ada" }]]]) });
    expect(pluginPresence(source, atSession, "s-9")).toBeUndefined();
  });
});

describe("pluginProjectWorktrees / pluginSessionVcs", () => {
  it("carries the branch, the status and the changed files", () => {
    const [tree] = pluginProjectWorktrees(state(), atMachine, "p-1");
    expect(tree).toMatchObject({ worktreeId: "w-1", ref: "main", isPrimary: true, state: "dirty", changedFiles: 2, ahead: 1, behind: 0 });
    expect(tree?.files).toEqual([{ path: "a.ts", status: "modified" }]);
  });

  it("prefers the live status over the copy on the listing", () => {
    const [tree] = pluginProjectWorktrees(state({ worktreeStatuses: new Map([["w-1", { state: "conflict", changedFiles: 9 }]]) }), atMachine, "p-1");
    expect(tree).toMatchObject({ state: "conflict", changedFiles: 9 });
  });

  it("refuses a project on another machine", () => {
    const source = state({ projects: new Map([["p-1", { projectId: "p-1", machineId: "m-2", name: "alpha", path: "/repo/alpha" }]]) });
    expect(pluginProjectWorktrees(source, atMachine, "p-1")).toEqual([]);
  });

  it("narrows a project-scoped read to the project it is bound to", () => {
    const source = state({
      projects: new Map([["p-2", { projectId: "p-2", machineId: MACHINE, name: "beta", path: "/repo/beta" }]]),
    });
    expect(pluginProjectWorktrees(source, { machineId: MACHINE, workspacePath: "/repo/alpha" }, "p-2")).toEqual([]);
    expect(pluginProjectWorktrees(source, atMachine, "p-2")).toHaveLength(0);
  });

  it("narrows a session-scoped read to the project its own session is in", () => {
    const source = state({
      projects: new Map([
        ["p-1", { projectId: "p-1", machineId: MACHINE, name: "alpha", path: "/repo/alpha" }],
        ["p-2", { projectId: "p-2", machineId: MACHINE, name: "beta", path: "/repo/beta" }],
      ]),
      sessions: new Map([["s-1", session("s-1", { projectId: "p-1" })]]),
    });
    expect(pluginProjectWorktrees(source, atSession, "p-1")).toHaveLength(1);
    expect(pluginProjectWorktrees(source, atSession, "p-2")).toEqual([]);
  });

  it("answers with the checkout the session is in", () => {
    expect(pluginSessionVcs(state(), atSession, "s-1")?.worktreeId).toBe("w-1");
  });

  it("answers unresolved rather than substituting another checkout for the one the session named", () => {
    const source = state({
      sessions: new Map([["s-1", session("s-1", { projectId: "p-1", worktreeId: "w-gone" })]]),
      worktrees: new Map([["p-1", [worktree("w-1", { isPrimary: true }), worktree("w-2", { isPrimary: false })]]]),
    });
    // Reporting the primary here would report *its* branch and *its* changed files as this
    // session's — a confident wrong answer about which files an agent touched, and indistinguishable
    // from a right one to a reader.
    expect(pluginSessionVcs(source, atSession, "s-1")).toBeUndefined();
  });

  it("falls back to the primary only when the session names no worktree at all", () => {
    const source = state({
      sessions: new Map([["s-1", session("s-1", { projectId: "p-1" })]]),
      worktrees: new Map([["p-1", [worktree("w-2", { isPrimary: false }), worktree("w-1", { isPrimary: true })]]]),
    });
    expect(pluginSessionVcs(source, atSession, "s-1")?.worktreeId).toBe("w-1");
  });

  it("answers nothing for a session with no project", () => {
    const source = state({ sessions: new Map([["s-1", session("s-1")]]) });
    expect(pluginSessionVcs(source, atSession, "s-1")).toBeUndefined();
  });
});

describe("pluginMachine", () => {
  it("answers for the identity's own machine", () => {
    expect(pluginMachine(state(), atMachine)).toEqual({
      machineId: MACHINE,
      name: "laptop",
      online: true,
      capabilities: ["claude"],
    });
  });

  it("answers nothing for a machine the identity is not on", () => {
    expect(pluginMachine(state(), { machineId: "m-2" })).toBeUndefined();
  });

  it("answers nothing at all for an instance bound to no machine", () => {
    // An `app`-level frame holds no machine; a read from one is refused rather than defaulted to
    // whatever machine happens to be around.
    expect(pluginMachine(state(), {})).toBeUndefined();
  });

  it("leaves a capability it was not told about absent, rather than reporting none", () => {
    const source = state({ machines: new Map([[MACHINE, { name: "laptop", online: true }]]) });
    expect(pluginMachine(source, atMachine)?.capabilities).toBeUndefined();
  });
});
