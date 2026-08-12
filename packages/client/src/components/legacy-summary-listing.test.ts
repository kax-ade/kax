import { describe, expect, it } from "vitest";
import { SessionSummary } from "@cadre/protocol";
import { groupSessionsByMachine } from "./machine-overview.js";

/**
 * A daemon older than the liveness split still reaches the sidebar.
 *
 * The migration (design §8) said an older daemon sending only `class` is mapped, and the mapping was
 * unit-tested on the schema — but nothing asserted the mapped summary survives all the way into the
 * list the user actually looks at. That gap mattered: when every session vanished from the app, the
 * version-skew path was the first suspect and there was no test to exonerate or convict it.
 *
 * A running daemon is not restarted when the client hot-reloads, so client-newer-than-daemon is the
 * *normal* state during development, not an edge case.
 */
describe("a legacy daemon's sessions still reach the chat list", () => {
  /** Exactly what a pre-liveness daemon puts on the wire: a `class`, and no `state`. */
  function legacyWire(sessionId: string, sessionClass: "human-started" | "app-managed"): unknown {
    return {
      sessionId,
      machineId: "m-1",
      vendor: "claude",
      cwd: "/work/cadre",
      status: "running",
      startedAt: "2026-06-15T09:30:00.000Z",
      lastSeq: 0,
      class: sessionClass,
    };
  }

  it("maps class to a state and lists the session, rather than dropping it", () => {
    const summaries = [
      SessionSummary.parse(legacyWire("s-human", "human-started")),
      SessionSummary.parse(legacyWire("s-app", "app-managed")),
    ];
    expect(summaries.map((s) => s.state)).toEqual(["occupied", "alive"]);

    const groups = groupSessionsByMachine(
      [{ machineId: "m-1", name: "studio", online: true, capabilities: [], lastSeenAt: "2026-06-15T09:30:00.000Z" }],
      summaries,
    );
    expect(groups.flatMap((g) => g.sessions.map((s) => s.sessionId))).toEqual(["s-human", "s-app"]);
  });

  /**
   * A machine the client has no roster entry for must still show its sessions under an "unknown"
   * heading. Dropping them would be the same failure wearing a different hat — the summaries arrive,
   * and the user sees an empty sidebar with nothing saying why.
   */
  it("keeps sessions whose machine is not in the roster", () => {
    const summary = SessionSummary.parse(legacyWire("s-orphan", "human-started"));
    const groups = groupSessionsByMachine([], [summary]);
    expect(groups.flatMap((g) => g.sessions.map((s) => s.sessionId))).toEqual(["s-orphan"]);
  });
});
