/**
 * The rules the permission bar follows, as assertions.
 *
 * These were unreachable before the derivation had a name: the values were computed in
 * `SessionPanel`'s render body and read straight into JSX, so the only way to test "which request
 * does the bar offer" was to render a pane and read the DOM.
 */

import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

import { permissionBarState } from "./permissionBar.js";

let seq = 0;
const event = (kind: string, data: Record<string, unknown>): SessionEventMsg => ({
  type: "session.event",
  sessionId: "s-1",
  seq: seq++,
  ts: "2026-06-08T10:00:00Z",
  event: { kind, data },
} as unknown as SessionEventMsg);

const request = (requestId: string, tool = "Bash") => event("permission_request", { requestId, tool });
const resolved = (requestId: string, decision: "allow" | "deny", name?: string) =>
  event("approval_resolved", { requestId, decision, name });
const withdrawn = (requestId: string, reason?: string) =>
  event("permission_withdrawn", { requestId, reason });

describe("permission bar state", () => {
  it("has nothing to offer for a transcript with no requests", () => {
    const state = permissionBarState([event("assistant_text", { text: "hi" })]);
    expect(state.pending).toBeUndefined();
    expect(state.resolution).toBeUndefined();
    expect(state.withdrawal).toBeUndefined();
  });

  it("offers the only open request, with its tool", () => {
    const state = permissionBarState([request("r-1", "Edit")]);
    expect(state.requestId).toBe("r-1");
    expect(state.tool).toBe("Edit");
  });

  /**
   * The deferred-followups 3c rule: the *latest* open question, not the first.
   *
   * **Two open requests, neither settled**, which is what makes this discriminating. An earlier
   * version of this test settled the first one - and a scan in either direction then returns `r-2`,
   * so it passed against a forward scan too and asserted nothing about ordering. Found by mutating
   * the loop and watching the suite stay green.
   */
  it("prefers the latest request that is still a question", () => {
    const state = permissionBarState([request("r-1"), request("r-2")]);
    expect(state.requestId).toBe("r-2");
    expect(state.resolution).toBeUndefined();
  });

  /** The same rule with a decided one in front, which is the shape it was written for. */
  it("skips a decided request to reach a later open one", () => {
    const state = permissionBarState([
      request("r-1"),
      resolved("r-1", "allow", "Yihao"),
      request("r-2"),
    ]);
    expect(state.requestId).toBe("r-2");
    expect(state.resolution).toBeUndefined();
  });

  it("falls back to the most recent request once every one is settled, so its badge stays", () => {
    const state = permissionBarState([
      request("r-1"),
      resolved("r-1", "allow", "Yihao"),
      request("r-2"),
      resolved("r-2", "deny", "Ada"),
    ]);
    expect(state.requestId).toBe("r-2");
    expect(state.resolution).toEqual({ name: "Ada", decision: "deny" });
  });

  it("marks a decision the daemon recorded as local, and only that one (#893)", () => {
    const local = event("approval_resolved", { requestId: "r-1", decision: "allow", name: "Ada", origin: "local" });
    expect(permissionBarState([request("r-1"), local]).resolution).toEqual({
      name: "Ada",
      decision: "allow",
      local: true,
    });
  });

  /** A withdrawal is not a decision, and must never be rendered as one. */
  it("reports a withdrawal as a withdrawal, not as somebody's decision", () => {
    const state = permissionBarState([request("r-1"), withdrawn("r-1", "the gate timed out")]);
    expect(state.requestId).toBe("r-1");
    expect(state.withdrawal).toEqual({ reason: "the gate timed out" });
    expect(state.resolution).toBeUndefined();
  });

  it("counts a withdrawn request as settled when choosing what to offer", () => {
    const state = permissionBarState([request("r-1"), withdrawn("r-1"), request("r-2")]);
    expect(state.requestId).toBe("r-2");
  });

  /** The session's own gate withdraws with the reason only it knows; a later sweep must not win. */
  it("keeps the first withdrawal reason", () => {
    const state = permissionBarState([
      request("r-1"),
      withdrawn("r-1", "the gate refused on a deadline"),
      withdrawn("r-1", "no longer answerable"),
    ]);
    expect(state.withdrawal?.reason).toBe("the gate refused on a deadline");
  });

  it("names the decider by userId when no display name came through", () => {
    const state = permissionBarState([
      request("r-1"),
      event("approval_resolved", { requestId: "r-1", decision: "allow", userId: "u-7" }),
    ]);
    expect(state.resolution).toEqual({ name: "u-7", decision: "allow" });
  });

  it("defaults a missing reason and a missing tool rather than rendering undefined", () => {
    const state = permissionBarState([
      event("permission_request", { requestId: "r-1" }),
      withdrawn("r-1"),
    ]);
    expect(state.tool).toBe("tool");
    expect(state.withdrawal?.reason).toBe("no longer answerable");
  });
});
