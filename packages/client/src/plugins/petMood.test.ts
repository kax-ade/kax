import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { petMood } from "./petMood.js";

function event(kind: string, data: Record<string, unknown> = {}, ts = "2026-01-01T00:00:00.000Z"): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq: 1, ts, event: { kind, data } } as unknown as SessionEventMsg;
}

const alive = { status: "running", state: "alive" } as const;

describe("petMood", () => {
  it("sleeps with no session, a dead one, an ended one, or an offline machine", () => {
    expect(petMood({ session: undefined, online: true, events: [] }).mood).toBe("sleeping");
    expect(petMood({ session: { status: "running", state: "dead" }, online: true, events: [] }).mood).toBe("sleeping");
    expect(petMood({ session: { status: "ended", state: "alive" }, online: true, events: [] }).mood).toBe("sleeping");
    expect(petMood({ session: alive, online: false, events: [] }).mood).toBe("sleeping");
  });

  it("is idle for a live session with nothing going on", () => {
    expect(petMood({ session: alive, online: undefined, events: [event("user_message"), event("state_update", { state: "idle" })] }).mood).toBe("idle");
  });

  it("works with the agent's verb and target while a turn runs, and thinks while it thinks", () => {
    const running = [
      event("user_message"),
      event("state_update", { state: "running" }),
      event("tool_call", { toolCallId: "t1", name: "Read", input: { file_path: "/repo/src/app.ts" } }),
    ];
    expect(petMood({ session: alive, online: true, events: running })).toEqual({ mood: "working", verb: "reading", target: "app.ts" });
    const thinking = [event("state_update", { state: "running" }), event("agent_thought_chunk", { text: "hm" })];
    expect(petMood({ session: alive, online: true, events: thinking }).mood).toBe("thinking");
  });

  it("waits on an unanswered permission request, by state or by the request itself", () => {
    expect(petMood({ session: alive, online: true, events: [event("state_update", { state: "requires_action" })] }).mood).toBe("waiting");
    const asked = [event("state_update", { state: "idle" }), event("permission_request", { requestId: "r-1", tool: "Edit" })];
    expect(petMood({ session: alive, online: true, events: asked }).mood).toBe("waiting");
    const answered = [...asked, event("approval_resolved", { requestId: "r-1", decision: "allow", name: "me" })];
    expect(petMood({ session: alive, online: true, events: answered }).mood).toBe("idle");
  });

  it("is not upset by a subagent's error (#1033)", () => {
    const events = [event("state_update", { state: "idle" }), event("error", { message: "x", subagentId: "c-1" })];
    expect(petMood({ session: alive, online: true, events }).mood).toBe("idle");
  });

  it("is upset by an errored session or an error as the newest event", () => {
    expect(petMood({ session: { status: "error", state: "alive" }, online: true, events: [] }).mood).toBe("error");
    expect(petMood({ session: alive, online: true, events: [event("state_update", { state: "idle" }), event("error", { message: "x" })] }).mood).toBe("error");
  });
});
