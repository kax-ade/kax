/**
 * What becomes a desktop notification, what does not, and where a click goes.
 *
 * Driven through a fake engine and a fake sink, so every case is the wire in and the posts out:
 * the notifier reads nothing else.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonEventMsg, SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "../store/store.js";
import { createNotifier, FRESH_MS, SEED_WINDOW_MS, SETTLE_MS, STALL_SETTLE_MS, type NotificationRequest, type NotificationTarget } from "./notifier.js";

const T0 = Date.parse("2026-10-12T10:00:00.000Z");

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m1",
    vendor: "claude",
    cwd: "/w",
    name: "Fix the build",
    status: "running",
    startedAt: "2026-10-12T09:00:00.000Z",
    lastSeq: 4,
    state: "alive",
    ...extra,
  } as SessionSummary;
}

function harness(options: { connected?: boolean } = {}) {
  const store = createSessionStore();
  store.getState().setUserId("me");
  store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s1")] } as DaemonEventMsg);
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  let clock = T0;
  const timers: { at: number; fn: () => void }[] = [];
  const activity: NotificationRequest[] = [];
  const posted: { request: NotificationRequest; onlyInBackground: boolean }[] = [];
  const clicks = new Set<(id: string) => void>();
  const navigated: NotificationTarget[] = [];
  let status: "connected" | "disconnected" = options.connected === false ? "disconnected" : "connected";
  const statusHandlers = new Set<(s: "connected" | "disconnected") => void>();
  const dispose = createNotifier({
    store,
    engine: {
      onEvent: (h) => { handlers.add(h); return () => { handlers.delete(h); }; },
      status: () => status,
      onStatusChange: (h) => { statusHandlers.add(h); return () => { statusHandlers.delete(h); }; },
    },
    sink: {
      async show(request, onlyInBackground) { posted.push({ request, onlyInBackground }); },
      onActivated(handler) { clicks.add(handler); return () => { clicks.delete(handler); }; },
    },
    navigate: (target) => { navigated.push(target); },
    onNotification: (request) => activity.push(request),
    now: () => clock,
    setTimer: (fn, ms) => { timers.push({ at: clock + ms, fn }); },
  });
  return {
    store,
    posted,
    activity,
    navigated,
    dispose,
    fire: (e: DaemonEventMsg) => { for (const h of handlers) h(e); },
    advance: (ms: number) => {
      clock += ms;
      for (const timer of timers.splice(0).filter((tm) => { if (tm.at <= clock) return true; timers.push(tm); return false; })) timer.fn();
    },
    click: (id: string) => { for (const c of clicks) c(id); },
    setStatus: (next: "connected" | "disconnected") => { status = next; for (const h of statusHandlers) h(next); },
  };
}

function ev(seq: number, kind: string, data: unknown, at = T0, sessionId = "s1"): SessionEventMsg {
  return { type: "session.event", sessionId, seq, ts: new Date(at).toISOString(), event: { kind, data } } as SessionEventMsg;
}

describe("notifier", () => {
  it("does not deliver a held approval after the notifier was disposed", () => {
    const h = harness();
    h.fire(ev(5, "permission_request", { requestId: "late", tool: "Bash" }));
    h.dispose();
    h.advance(SETTLE_MS);
    expect(h.posted).toHaveLength(0);
    expect(h.activity).toHaveLength(0);
  });
  it("gives activity a durable identity across fresh notifier instances", () => {
    const first = harness();
    first.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    first.dispose();
    const restarted = harness();
    restarted.advance(1000);
    restarted.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(restarted.activity[0].id).toBe(first.activity[0].id);
    expect(restarted.posted[0].request.id).not.toBe(first.posted[0].request.id);
  });
  it("records activity with OS notifications off without announcing replay", () => {
    const h = harness();
    h.store.setState({ notificationMode: "off" });
    h.fire(ev(4, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.activity).toHaveLength(0);
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.activity).toMatchObject([{ kind: "done" }]);
    expect(h.posted).toHaveLength(0);
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.activity).toHaveLength(1);
  });
  it("posts a finished turn with the agent's last words, and routes its click to the session", () => {
    const h = harness();
    h.fire(ev(5, "assistant_text", { text: "All tests\npass now." }));
    h.fire(ev(6, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].request).toMatchObject({ kind: "done", title: "Finished: Fix the build", body: "All tests pass now." });
    expect(h.posted[0].onlyInBackground).toBe(true);
    h.click(h.posted[0].request.id);
    expect(h.navigated).toEqual([{ contextId: h.store.getState().active.contextId, sessionId: "s1" }]);
  });

  it("does not post a turn that was interrupted", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "cancelled" }));
    expect(h.posted).toHaveLength(0);
  });

  it("posts nothing for history the roster already accounted for, or a duplicate delivery", () => {
    const h = harness();
    h.fire(ev(4, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(0);
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(1);
  });

  it("posts nothing for an event past the roster's seq that is long past", () => {
    const h = harness();
    h.fire(ev(9, "state_update", { state: "idle", stopReason: "end_turn" }, T0 - FRESH_MS - 1));
    expect(h.posted).toHaveLength(0);
  });

  it("posts a permission request once it has stayed unanswered", () => {
    const h = harness();
    h.fire(ev(5, "permission_request", { requestId: "r1", tool: "Bash" }));
    expect(h.posted).toHaveLength(0);
    h.advance(SETTLE_MS);
    expect(h.posted.map((p) => p.request)).toMatchObject([{ kind: "approval", title: "Approval needed: Fix the build", body: "The agent wants to use Bash." }]);
  });

  it("drops a permission request answered before it would have been posted", () => {
    const h = harness();
    h.fire(ev(5, "permission_request", { requestId: "r1", tool: "Bash" }));
    h.fire(ev(6, "approval_resolved", { requestId: "r1", userId: "u2", name: "Ana", decision: "allow", scope: "once" }));
    h.advance(SETTLE_MS);
    expect(h.posted).toHaveLength(0);
  });

  it("posts the agent's question with its prompt", () => {
    const h = harness();
    h.fire(ev(5, "agent_question", { requestId: "q1", vendorTool: "AskUserQuestion", allowNotes: false,
      questions: [{ id: "a", prompt: "Which database?", kind: "single", options: [], allowOther: true }] }));
    h.advance(SETTLE_MS);
    expect(h.posted.map((p) => p.request)).toMatchObject([{ kind: "question", body: "Which database?" }]);
  });

  it("posts a message that mentions the reader, naming who wrote it, and not one the reader wrote", () => {
    const h = harness();
    h.fire(ev(5, "user_message", { userId: "me", name: "Me", text: "@me note to self", mentions: [{ userId: "me", name: "Me", start: 0, len: 3 }] }));
    h.fire(ev(6, "user_message", { userId: "u2", name: "Ana", text: "@me can you look?", mentions: [{ userId: "me", name: "Me", start: 0, len: 3 }] }));
    h.fire(ev(7, "user_message", { userId: "u2", name: "Ana", text: "@bo not you", mentions: [{ userId: "bo", name: "Bo", start: 0, len: 3 }] }));
    expect(h.posted.map((p) => p.request)).toMatchObject([{ kind: "mention", title: "Ana mentioned you in Fix the build", body: "@me can you look?" }]);
  });

  it("treats the mention seed as a baseline, and a later rise as a mention", () => {
    const h = harness();
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 2 } } as DaemonEventMsg);
    expect(h.posted).toHaveLength(0);
    h.advance(SEED_WINDOW_MS);
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 3 } } as DaemonEventMsg);
    h.fire({ type: "mention.state", sessionId: "s1", pending: {} } as DaemonEventMsg);
    expect(h.posted.map((p) => p.request.kind)).toEqual(["mention"]);
  });

  it("does not post a mention twice when the message already said it", () => {
    const h = harness();
    h.advance(SEED_WINDOW_MS);
    h.fire({ type: "mention.state", sessionId: "s1", pending: {} } as DaemonEventMsg);
    h.fire(ev(5, "user_message", { userId: "u2", name: "Ana", text: "@me hi", mentions: [{ userId: "me", name: "Me", start: 0, len: 3 }] }, T0 + SEED_WINDOW_MS));
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 1 } } as DaemonEventMsg);
    expect(h.posted).toHaveLength(1);
  });

  it("is silent for scripts' sessions and subagents", () => {
    const h = harness();
    h.store.getState().applyEvent({ type: "session.list.result", sessions: [
      summary("s1"), summary("auto", { automated: true }), summary("sub", { parentSessionId: "s1" }),
    ] } as DaemonEventMsg);
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }, T0, "auto"));
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }, T0, "sub"));
    expect(h.posted).toHaveLength(0);
  });

  it("follows the setting: off posts nothing, always asks the sink to post in front too", () => {
    const h = harness();
    h.store.getState().setNotificationMode("off");
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(0);
    h.store.getState().setNotificationMode("always");
    h.fire(ev(6, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted.map((p) => p.onlyInBackground)).toEqual([false]);
  });

  it("treats a replay below a refreshed roster as history after a reconnect", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.store.getState().applyEvent({ type: "session.list.result", sessions: [summary("s1", { lastSeq: 10 })] } as DaemonEventMsg);
    h.fire(ev(6, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(0);
  });

  it("re-seeds mention counts on a reconnect instead of comparing against the old connection's", () => {
    const h = harness();
    h.advance(SEED_WINDOW_MS);
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 1 } } as DaemonEventMsg);
    expect(h.posted).toHaveLength(1);
    h.setStatus("disconnected");
    h.setStatus("connected");
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 2 } } as DaemonEventMsg);
    expect(h.posted).toHaveLength(1);
  });

  it("does not post a mention twice when the count arrived before the message", () => {
    const h = harness();
    h.advance(SEED_WINDOW_MS);
    h.fire({ type: "mention.state", sessionId: "s1", pending: { me: 1 } } as DaemonEventMsg);
    h.fire(ev(5, "user_message", { userId: "u2", name: "Ana", text: "@me hi", mentions: [{ userId: "me", name: "Me", start: 0, len: 3 }] }, T0 + SEED_WINDOW_MS));
    expect(h.posted).toHaveLength(1);
  });

  it("says a session stopped when its agent exits mid-turn, and nothing when it exits at rest", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.fire(ev(6, "state_update", { state: "idle", stopReason: "_exited" }));
    expect(h.posted.map((p) => p.request.kind)).toEqual(["error"]);
    h.fire(ev(7, "state_update", { state: "idle", stopReason: "_exited" }));
    expect(h.posted).toHaveLength(1);
  });

  it("ignores a subagent's own turn ending and words inside the parent's stream", () => {
    const h = harness();
    h.fire(ev(5, "assistant_text", { text: "parent words" }));
    h.fire(ev(6, "assistant_text", { text: "child words", subagentId: "a1" }));
    h.fire(ev(7, "state_update", { state: "idle", stopReason: "end_turn", subagentId: "a1" }));
    expect(h.posted).toHaveLength(0);
    h.fire(ev(8, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted.map((p) => p.request.body)).toEqual(["parent words"]);
  });

  it("ignores a click on a notification it did not post, and stops listening once disposed", () => {
    const h = harness();
    h.click("cadre-n999");
    expect(h.navigated).toHaveLength(0);
    h.dispose();
    h.fire(ev(5, "state_update", { state: "idle", stopReason: "end_turn" }));
    expect(h.posted).toHaveLength(0);
  });
});

describe("notifier: a stalled step (#1396)", () => {
  const MIN = 60_000;
  // The threshold is a persisted setting, so a case that turns it off must not leak into the next.
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());
  const sleep = (seq: number, at = T0) => ev(seq, "tool_call", { toolCallId: "t-1", name: "Bash", input: { command: "sleep 900" } }, at);

  it("posts once when a running turn has had no event for the threshold, and the click opens it", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.fire(sleep(6));
    h.advance(10 * MIN - 1);
    expect(h.posted).toHaveLength(0);
    h.advance(1);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]!.request).toMatchObject({ kind: "stalled", title: "No progress: Fix the build" });
    expect(h.posted[0]!.request.body).toContain("10 min");
    h.click(h.posted[0]!.request.id);
    expect(h.navigated).toEqual([{ contextId: h.store.getState().active.contextId, sessionId: "s1" }]);
    h.advance(60 * MIN);
    expect(h.posted).toHaveLength(1);
  });

  it("is re-armed by any progress, a subagent's included, and dropped when the turn settles", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.advance(8 * MIN);
    h.fire(ev(6, "tool_call", { toolCallId: "c", name: "Bash", subagentId: "sub-1" }, T0 + 8 * MIN));
    h.advance(8 * MIN);
    expect(h.posted).toHaveLength(0);
    h.fire(ev(7, "state_update", { state: "idle", stopReason: "end_turn" }, T0 + 16 * MIN));
    h.posted.length = 0;
    h.advance(60 * MIN);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(0);
  });

  it("never calls a turn waiting on a person stuck, and Never turns it off", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "requires_action" }));
    h.advance(30 * MIN);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(0);
    const off = harness();
    off.store.getState().setStallMinutes(0);
    off.fire(ev(5, "state_update", { state: "running" }));
    off.advance(30 * MIN);
    expect(off.posted).toHaveLength(0);
  });

  it("calls a session stuck at once when it went quiet long before this client saw it", () => {
    const h = harness();
    // A replay: at or below the roster's lastSeq (4), and forty minutes old.
    h.fire(ev(3, "state_update", { state: "running" }, T0 - 41 * MIN));
    h.fire(ev(4, "tool_call", { toolCallId: "t-1", name: "Bash" }, T0 - 40 * MIN));
    // Not on the instant: the rest of the replay may still be in flight.
    h.advance(STALL_SETTLE_MS - 1);
    expect(h.posted).toHaveLength(0);
    h.advance(1);
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]!.request.body).toContain("40 min");
  });

  it("does not let a subagent's own lifecycle speak for the parent", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.fire(ev(6, "state_update", { state: "idle", stopReason: "end_turn", subagentId: "sub-1" }, T0 + MIN));
    h.advance(11 * MIN);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(1);
    // …and a child starting does not arm a parent that is waiting on a person.
    const w = harness();
    w.fire(ev(5, "state_update", { state: "requires_action" }));
    w.fire(ev(6, "state_update", { state: "running", subagentId: "sub-1" }));
    w.advance(30 * MIN);
    expect(w.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(0);
  });

  it("ignores a replayed event older than what it already took", () => {
    const h = harness();
    h.fire(ev(10, "state_update", { state: "running" }));
    h.fire(ev(7, "state_update", { state: "idle", stopReason: "end_turn" }));
    h.advance(11 * MIN);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(1);
    const done = harness();
    done.fire(ev(10, "state_update", { state: "idle", stopReason: "end_turn" }));
    done.fire(ev(7, "state_update", { state: "running" }));
    done.advance(30 * MIN);
    expect(done.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(0);
  });

  it("follows a threshold changed while a silence is being timed, either way", () => {
    const up = harness();
    up.fire(ev(5, "state_update", { state: "running" }));
    up.store.getState().setStallMinutes(15);
    up.advance(10 * MIN);
    expect(up.posted).toHaveLength(0);
    up.advance(5 * MIN);
    expect(up.posted).toHaveLength(1);
    localStorage.clear();
    const on = harness();
    on.store.getState().setStallMinutes(0);
    on.fire(ev(5, "state_update", { state: "running" }));
    on.advance(20 * MIN);
    expect(on.posted).toHaveLength(0);
    on.store.getState().setStallMinutes(5);
    on.advance(STALL_SETTLE_MS);
    expect(on.posted).toHaveLength(1);
  });

  it("drops its timers when the connection does, so a turn it can no longer see is not called stuck", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.setStatus("disconnected");
    h.advance(30 * MIN);
    expect(h.posted).toHaveLength(0);
  });

  it("does not call a finished turn stuck when its idle arrives in a later replay frame", () => {
    const h = harness();
    h.fire(ev(3, "state_update", { state: "running" }, T0 - 60 * MIN));
    h.advance(1_000);
    h.fire(ev(4, "state_update", { state: "idle", stopReason: "end_turn" }, T0 - 50 * MIN));
    h.advance(30 * MIN);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(0);
  });

  it("re-arms a watch on reconnect even though the resumed events carry no new running edge", () => {
    const h = harness();
    h.fire(ev(5, "state_update", { state: "running" }));
    h.fire(ev(6, "tool_call", { toolCallId: "t-1", name: "Bash" }, T0 + 1_000));
    h.setStatus("disconnected");
    h.advance(20 * MIN);
    expect(h.posted).toHaveLength(0);
    h.setStatus("connected");
    h.advance(STALL_SETTLE_MS);
    expect(h.posted.filter((p) => p.request.kind === "stalled")).toHaveLength(1);
  });
});

/**
 * #1387: a plugin job (Asset Studio's image generation) is posted when the agent's check says it is
 * done, failed, or still running past the stalled-step threshold.
 */
describe("notifier: background tasks", () => {
  // The switch is a persisted setting, and a fresh store reads what the last case saved.
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());
  const TOOL = "mcp__cadre__asset_studio__generate_image";
  const POLL = "mcp__cadre__asset_studio__operation_status";
  /** Claude's shape: the MCP content blocks, JSON-encoded, in `output`. */
  const answer = (operation: Record<string, unknown>) =>
    JSON.stringify([{ type: "text", text: JSON.stringify(operation, null, 2) }]);
  const op = (status: string, extra: Record<string, unknown> = {}) => ({
    id: "op-1", kind: "create", status, projectId: "p1", prompt: "a knight, idle pose",
    createdAt: new Date(T0).toISOString(), ...extra,
  });
  function call(h: ReturnType<typeof harness>, seq: number, id: string, name: string, operation: Record<string, unknown>, at = T0) {
    h.fire(ev(seq, "tool_call", { toolCallId: id, name, input: {} }, at));
    h.fire(ev(seq + 1, "tool_result", { toolCallId: id, output: answer(operation), isError: false }, at));
  }

  it("posts the image when the agent's check says it is done, with the prompt as the body", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("queued"));
    expect(h.posted).toHaveLength(0);
    call(h, 7, "c2", POLL, op("completed", { finishedAt: new Date(T0).toISOString() }));
    expect(h.posted.map((p) => p.request)).toEqual([
      expect.objectContaining({ kind: "done", title: "Background task done: Fix the build", body: "a knight, idle pose" }),
    ]);
    // Asked again: already said.
    call(h, 9, "c3", POLL, op("completed", { finishedAt: new Date(T0).toISOString() }));
    expect(h.posted).toHaveLength(1);
  });

  it("posts a failure with the plugin's reason, and nothing for a cancel", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running", { id: "op-a" }));
    call(h, 7, "c2", POLL, op("failed", { id: "op-a", error: { message: "provider said no" } }));
    call(h, 9, "c3", TOOL, op("running", { id: "op-b" }));
    call(h, 11, "c4", POLL, op("cancelled", { id: "op-b" }));
    expect(h.posted.map((p) => p.request)).toEqual([
      expect.objectContaining({ kind: "error", title: "Background task failed: Fix the build", body: "a knight, idle pose: provider said no" }),
    ]);
  });

  it("posts once when nothing more is heard of a running job for the threshold", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running"));
    h.advance(6 * 60_000);
    // A fresh answer re-arms the watch: six minutes after it is not ten minutes of silence.
    call(h, 7, "c2", POLL, op("running"), T0 + 6 * 60_000);
    h.advance(6 * 60_000);
    expect(h.posted).toHaveLength(0);
    h.advance(4 * 60_000);
    expect(h.posted.map((p) => p.request)).toEqual([
      expect.objectContaining({ kind: "stalled", title: "Background task stuck: Fix the build", body: "Nothing has been heard of a knight, idle pose for 10 min." }),
    ]);
    h.advance(60 * 60_000);
    expect(h.posted).toHaveLength(1);
  });

  it("does not call a job stuck once an answer says it settled, and posts the plugin's own unresponsive", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running", { id: "a" }));
    call(h, 7, "c2", POLL, op("cancelled", { id: "a" }));
    h.advance(30 * 60_000);
    expect(h.posted).toHaveLength(0);
    call(h, 9, "c3", "mcp__cadre__unreal_build__build", { id: "run-1", state: "running", label: "Build MyGameEditor" }, T0 + 30 * 60_000);
    call(h, 11, "c4", "mcp__cadre__unreal_build__build_status", { run: { id: "run-1", state: "unresponsive", label: "Build MyGameEditor" } }, T0 + 30 * 60_000);
    expect(h.posted.map((p) => p.request)).toEqual([
      expect.objectContaining({ kind: "stalled", body: "Build MyGameEditor has stopped responding." }),
    ]);
  });

  it("is quiet about an old job the agent reads, a tool that is not a plugin's, and when switched off", () => {
    const h = harness();
    // Finished an hour ago and never seen running: history, not news.
    call(h, 5, "c1", POLL, op("completed", { id: "old", finishedAt: new Date(T0 - 3_600_000).toISOString() }));
    // Same answer from a tool that is not a plugin tool.
    call(h, 7, "c2", "Bash", op("running", { id: "x" }));
    call(h, 9, "c3", "Bash", op("completed", { id: "x" }));
    expect(h.posted).toHaveLength(0);
    h.store.getState().setNotifyBackgroundTasks(false);
    call(h, 11, "c4", TOOL, op("running", { id: "y" }));
    call(h, 13, "c5", POLL, op("completed", { id: "y" }));
    expect(h.posted).toHaveLength(0);
  });

  it("does not announce an old job again when the agent re-reads it after a replay that settled it", () => {
    const h = harness();
    // History the roster already covers (seq <= 4): the job ran and finished long ago.
    const old = T0 - 3_600_000;
    call(h, 1, "c1", TOOL, op("running"), old);
    call(h, 3, "c2", POLL, op("completed", { finishedAt: new Date(old).toISOString() }), old);
    // Now the agent asks about it again.
    call(h, 5, "c3", POLL, op("completed", { finishedAt: new Date(old).toISOString() }));
    expect(h.posted).toHaveLength(0);
  });

  it("keeps two plugins' jobs with the same id apart", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running", { id: "1" }));
    call(h, 7, "c2", "mcp__cadre__unreal_build__build", { id: "1", state: "running", label: "Build" });
    call(h, 9, "c3", POLL, op("completed", { id: "1" }));
    call(h, 11, "c4", "mcp__cadre__unreal_build__build_status", { run: { id: "1", state: "succeeded", label: "Build" } });
    expect(h.posted.map((p) => p.request.body)).toEqual(["a knight, idle pose", "Build"]);
  });

  it("does not time a job's silence while disconnected, even when the threshold changes", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running"));
    h.setStatus("disconnected");
    h.store.getState().setStallMinutes(2);
    h.advance(30 * 60_000);
    expect(h.posted).toHaveLength(0);
    h.setStatus("connected");
    h.advance(STALL_SETTLE_MS);
    expect(h.posted.map((p) => p.request.kind)).toEqual(["stalled"]);
  });

  it("does not call a job stuck when the agent checked on it during a disconnect", () => {
    const h = harness();
    call(h, 5, "c1", TOOL, op("running"));
    h.setStatus("disconnected");
    h.advance(9 * 60_000);
    // Delivered on reconnect, already older than FRESH_MS: not news, but still word of the job.
    call(h, 7, "c2", POLL, op("running"), T0 + 6 * 60_000);
    h.setStatus("connected");
    h.advance(STALL_SETTLE_MS);
    expect(h.posted).toHaveLength(0);
    // Ten minutes from the check at minute six, not from the start.
    h.advance(6 * 60_000);
    expect(h.posted).toHaveLength(0);
    h.advance(60_000);
    expect(h.posted.map((p) => p.request.kind)).toEqual(["stalled"]);
  });

  it("does not post an unresponsive run it never saw going", () => {
    const h = harness();
    call(h, 5, "c1", "mcp__cadre__unreal_build__build_status", { run: { id: "old", state: "unresponsive", label: "Build" } });
    expect(h.posted).toHaveLength(0);
  });

  it("reads Codex's shape, the MCP result object, too", () => {
    const h = harness();
    h.fire(ev(5, "tool_call", { toolCallId: "c1", name: TOOL, input: {} }));
    h.fire(ev(6, "tool_result", { toolCallId: "c1", output: { content: [], structuredContent: op("running") }, isError: false }));
    h.fire(ev(7, "tool_call", { toolCallId: "c2", name: POLL, input: {} }));
    h.fire(ev(8, "tool_result", { toolCallId: "c2", output: { content: [], structuredContent: op("completed") }, isError: false }));
    expect(h.posted.map((p) => p.request.kind)).toEqual(["done"]);
  });
});
