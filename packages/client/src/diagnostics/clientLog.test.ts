/**
 * #750 row 6: the relay transport's telemetry, kept and — for the few kinds a user is owed an
 * explanation for — said on screen. The lines below are the transport's own wording
 * (`packages/transport/src/relay-client.ts`), which is what the matching keys on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLIENT_LOG_TAIL,
  clientTransportLog,
  noteTransportLine,
  resetClientTransportLog,
} from "./clientLog.js";
import { resetWorkbenchProblems, workbenchProblems } from "../workbench/problems.js";

describe("the relay transport's log sink", () => {
  beforeEach(() => {
    resetClientTransportLog();
    resetWorkbenchProblems();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("surfaces a frame the relay could not carry", () => {
    const id = noteTransportLine(
      "[cadre:relay] refused to send a 2000000-byte pty.input frame: over the 1048576-byte relay frame budget and not splittable.",
    );
    expect(id).toBeDefined();
    expect(workbenchProblems().map((held) => held.detail)).toEqual([
      expect.stringContaining("2000000-byte pty.input"),
    ]);
  });

  it("surfaces a grant sealed by an unpinned key", () => {
    noteTransportLine(
      "[cadre:relay] refused a session key grant for machine=m-1 session=s-1: it is sealed by a key this client has not pinned.",
    );
    expect(workbenchProblems()).toHaveLength(1);
  });

  it("collapses repeats of one kind into one card", () => {
    noteTransportLine("[cadre:relay] refused to send a 10-byte a frame: over the budget");
    noteTransportLine("[cadre:relay] refused to send a 20-byte b frame: over the budget");
    expect(workbenchProblems()).toHaveLength(1);
    expect(workbenchProblems()[0]?.detail).toContain("20-byte b");
  });

  it("does not raise a card for the reassembler's ordinary drops", () => {
    noteTransportLine("[cadre:relay] chunk dropped: group g-1 expired with 3 chunks assembled");
    noteTransportLine("[cadre:relay] chunk dropped: chunk 2 of group g-2 arrived twice");
    expect(workbenchProblems()).toEqual([]);
  });

  it("does not misfile a quoted message inside another line", () => {
    noteTransportLine("[cadre:relay-ws] a message handler threw: refused to send a frame");
    noteTransportLine("[cadre:relay] no key grants for machine=m-1: refused a session key grant for machine=m-1");
    expect(workbenchProblems()).toEqual([]);
  });

  it("keeps routine lines, and key refusals the badge already states, off the screen", () => {
    noteTransportLine("[cadre:webrtc] data path open path=direct");
    noteTransportLine("[cadre:relay] no key grants for machine=m-1: 403. Nothing on this machine can be read");
    expect(workbenchProblems()).toEqual([]);
    expect(clientTransportLog()).toEqual([
      "[cadre:webrtc] data path open path=direct",
      "[cadre:relay] no key grants for machine=m-1: 403. Nothing on this machine can be read",
    ]);
  });

  it("keeps only the newest lines", () => {
    for (let n = 0; n < CLIENT_LOG_TAIL + 5; n += 1) noteTransportLine(`[cadre:webrtc] line ${n}`);
    expect(clientTransportLog()).toHaveLength(CLIENT_LOG_TAIL);
    expect(clientTransportLog()[0]).toBe("[cadre:webrtc] line 5");
  });
});
