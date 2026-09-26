import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { automatedFilterOf, hiddenSessionIds, isAutomatedSession, partitionAutomated } from "./automated.js";

function s(sessionId: string, over: Partial<SessionSummary> = {}): Pick<SessionSummary, "sessionId" | "automated" | "tracked" | "parentSessionId"> {
  return { sessionId, ...over };
}

const ids = (list: { sessionId: string }[]) => list.map((x) => x.sessionId);

describe("isAutomatedSession (#977)", () => {
  it("is the daemon's flag, and nothing else", () => {
    expect(isAutomatedSession(s("a", { automated: true }))).toBe(true);
    // Unknown metadata is never hidden: absent and false both read as a person's.
    expect(isAutomatedSession(s("b"))).toBe(false);
    expect(isAutomatedSession(s("c", { automated: false }))).toBe(false);
  });

  it("never hides a conversation CADRE tracks, whatever the transcript said", () => {
    expect(isAutomatedSession(s("taken-over", { automated: true, tracked: true }))).toBe(false);
  });
});

describe("partitionAutomated", () => {
  const roster = [
    s("person"),
    s("agent-run", { automated: true }),
    s("agent-run-child", { parentSessionId: "agent-run" }),
    s("agent-run-grandchild", { parentSessionId: "agent-run-child" }),
    s("person-child", { parentSessionId: "person" }),
    s("taken-over", { automated: true, tracked: true }),
  ];

  it("hides automated sessions and the subagents under them, counting only the top-level rows", () => {
    const { visible, hidden } = partitionAutomated(roster, { show: false });
    expect(ids(visible)).toEqual(["person", "person-child", "taken-over"]);
    expect(hidden).toBe(1);
  });

  it("shows everything when the setting is on, and when nothing was asked", () => {
    expect(ids(partitionAutomated(roster, { show: true }).visible)).toEqual(ids(roster));
    expect(ids(partitionAutomated(roster, undefined).visible)).toEqual(ids(roster));
    expect(partitionAutomated(roster, undefined).hidden).toBe(0);
  });

  /** A child whose parent the roster lacks is drawn as a row, so hiding it must be counted. */
  it("counts a hidden subagent whose parent is not in the roster, since it would have been a row", () => {
    const { visible, hidden } = partitionAutomated([s("person"), s("orphan", { automated: true, parentSessionId: "gone" })], { show: false });
    expect(ids(visible)).toEqual(["person"]);
    expect(hidden).toBe(1);
  });

  it("keeps a session the reader opened, even though it is automated", () => {
    const { visible, hidden } = partitionAutomated(roster, { show: false, keep: new Set(["agent-run"]) });
    expect(ids(visible)).toContain("agent-run");
    expect(ids(visible)).toContain("agent-run-child");
    expect(hidden).toBe(0);
  });
});

describe("automatedFilterOf", () => {
  it("keeps the session on screen and every one revealed this run", () => {
    const filter = automatedFilterOf({ showAutomatedSessions: false, revealedSessions: new Set(["r"]), activeSessionId: "a" });
    expect(filter.show).toBe(false);
    expect([...(filter.keep ?? [])].sort()).toEqual(["a", "r"]);
    expect(automatedFilterOf({ showAutomatedSessions: true, revealedSessions: new Set() })).toEqual({ show: true });
  });
});

describe("hiddenSessionIds", () => {
  it("names what the list hides, so search can leave out the same sessions", () => {
    const hidden = hiddenSessionIds([s("person"), s("agent-run", { automated: true })], { show: false });
    expect([...hidden]).toEqual(["agent-run"]);
    expect(hiddenSessionIds([s("agent-run", { automated: true })], { show: true }).size).toBe(0);
  });
});
