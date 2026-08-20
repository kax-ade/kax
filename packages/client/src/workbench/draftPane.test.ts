import { describe, expect, it } from "vitest";
import { DRAFT_PANE_PREFIX, draftPaneId, draftPaneMachineId } from "./draftPane.js";

/**
 * The one property the whole "a draft rides the session editor" decision rests on: a draft id is
 * distinguishable from a session id, in both directions, with no ambiguity.
 *
 * If it were not, `panes.tsx` would render the wrong body for a real session and `openSession` would
 * refuse to attach one -- so this is the guard rail for two silent failures rather than a test of two
 * string operations.
 */
describe("draft pane ids", () => {
  it("round-trips a machine id", () => {
    expect(draftPaneMachineId(draftPaneId("m-1"))).toBe("m-1");
    // Relay machine ids are opaque; a uuid is the shape they actually take.
    const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(draftPaneMachineId(draftPaneId(uuid))).toBe(uuid);
  });

  it("answers undefined for every shape a session id takes", () => {
    for (const sessionId of ["s-1", "app-7", "0f8fad5b-d9cb-469f-a165-70867728950e", "vcs", ""]) {
      expect(draftPaneMachineId(sessionId)).toBeUndefined();
    }
  });

  /** `draft:` alone would address a draft keyed by nothing, and every caller would have to re-check. */
  it("rejects the bare prefix", () => {
    expect(draftPaneMachineId(DRAFT_PANE_PREFIX)).toBeUndefined();
  });
});
