import { describe, expect, it } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { automatedFilterOf, hiddenSessionIds, isAutomatedSession, partitionAutomated } from "./automated.js";

function s(sessionId: string, over: Partial<SessionSummary> = {}): Pick<SessionSummary, "sessionId" | "automated" | "tracked" | "parentSessionId" | "spawnSource"> {
  return { sessionId, ...over };
}

const ids = (list: { sessionId: string }[]) => list.map((x) => x.sessionId);

describe("isAutomatedSession (#977)", () => {
  it("uses the daemon flag or recognised automated provenance", () => {
    expect(isAutomatedSession(s("a", { automated: true }))).toBe(true);
    // Unknown metadata is never hidden: absent and false both read as a person's.
    expect(isAutomatedSession(s("b"))).toBe(false);
    expect(isAutomatedSession(s("c", { automated: false }))).toBe(false);
    expect(isAutomatedSession(s("sdk", { spawnSource: "claude-sdk" }))).toBe(true);
    expect(isAutomatedSession(s("cli", { spawnSource: "codex-cli" }))).toBe(false);
    expect(isAutomatedSession(s("gem-headless", { spawnSource: "gemini-headless" }))).toBe(true);
    expect(isAutomatedSession(s("gem-cli", { spawnSource: "gemini-cli" }))).toBe(false);
    expect(isAutomatedSession(s("gem-ide", { spawnSource: "gemini-desktop" }))).toBe(false);
    // Explicit `automated: false` from the daemon (e.g. a kept/taken-over or CADRE-spawned
    // Gemini session after restart) overrides an automated `spawnSource`.
    expect(isAutomatedSession(s("kept-after-restart", { spawnSource: "gemini-headless", automated: false, tracked: false }))).toBe(false);
    expect(isAutomatedSession(s("taken-over-restart", { spawnSource: "claude-sdk", automated: false, tracked: false }))).toBe(false);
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

  it("keeps a tracked child visible when its automated parent is hidden", () => {
    expect(ids(partitionAutomated([
      s("parent", { spawnSource: "claude-sdk" }),
      s("kept", { parentSessionId: "parent", tracked: true }),
    ], { show: false }).visible)).toEqual(["kept"]);
  });

  /** A child whose parent the roster lacks is drawn as a row, so hiding it must be counted. */
  it("counts a hidden subagent whose parent is not in the roster, since it would have been a row", () => {
    const { visible, hidden } = partitionAutomated([s("person"), s("orphan", { automated: true, parentSessionId: "gone" })], { show: false });
    expect(ids(visible)).toEqual(["person"]);
    expect(hidden).toBe(1);
  });

});

describe("automatedFilterOf", () => {
  it("uses the saved visibility preference", () => {
    expect(automatedFilterOf({ showAutomatedSessions: false })).toEqual({ show: false });
    expect(automatedFilterOf({ showAutomatedSessions: true })).toEqual({ show: true });
  });
});

describe("hiddenSessionIds", () => {
  it("names what the list hides, so search can leave out the same sessions", () => {
    const hidden = hiddenSessionIds([s("person"), s("agent-run", { automated: true })], { show: false });
    expect([...hidden]).toEqual(["agent-run"]);
    expect(hiddenSessionIds([s("agent-run", { automated: true })], { show: true }).size).toBe(0);
  });
});
