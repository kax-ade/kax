import { describe, expect, it } from "vitest";
import { DRAFT_PANE_PREFIX, activeSessionEditor, draftPaneId, draftPaneMachineId } from "./draftPane.js";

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

/**
 * Buddy mode closes every session editor that is not the active one, and a draft tab is a session
 * editor. So this two-line function is the whole of what keeps `+` from opening a tab that is closed
 * again in the same frame -- and, because closing a folderless draft throws it away, from taking the
 * new chat's sidebar row with it. `e2e/app-boot.spec.ts` drives that end to end.
 */
describe("which session editor is on screen", () => {
  it("names the session when no draft is open", () => {
    expect(activeSessionEditor({ activeSessionId: "s-1" })).toBe("s-1");
  });

  it("names the draft's pane when one is", () => {
    expect(activeSessionEditor({ activeSessionId: "s-1", activeDraftMachineId: "m-1" })).toBe("draft:m-1");
  });

  /* The marker is only ever set by the editor saying a draft tab became active, so it is the newer
     statement of what the user is looking at -- and `activeSessionId` is deliberately left alone
     while it is set, because clearing it would delete the selection memory's slot. */
  it("prefers the draft, because the marker is the later statement", () => {
    expect(activeSessionEditor({ activeDraftMachineId: "m-2" })).toBe("draft:m-2");
  });

  it("answers undefined when nothing is selected", () => {
    expect(activeSessionEditor({})).toBeUndefined();
  });
});
