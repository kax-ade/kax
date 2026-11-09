import { describe, expect, it } from "vitest";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { createSessionStore } from "../store/store.js";
import { emptyConfigStore } from "../store/configStore.js";
import { NotificationInbox, attentionCount } from "./inbox.js";

const summary = (sessionId = "s1", extra = {}) => ({ sessionId, name: "Build garden", vendor: "claude", machineId: "m1", cwd: "/garden", state: "alive", status: "running", startedAt: "2026-11-06T00:00:00Z", lastSeq: 100, ...extra }) as SessionSummary;
const event = (seq: number, kind: string, data: unknown, sessionId = "s1") => ({ type: "session.event", sessionId, seq, ts: "2026-11-06T00:00:00Z", event: { kind, data } }) as SessionEventMsg;
const question = (seq = 1, requestId = "q1") => event(seq, "agent_question", { requestId, questions: [{ id: "q", prompt: "Which garden?" }] });
function harness() {
  const store = createSessionStore();
  store.getState().contexts.get("local")!.sessions.set("s1", summary());
  store.setState({ sessions: new Map([["s1", summary()]]) });
  const inbox = new NotificationInbox(store);
  const setEvents = (events: SessionEventMsg[]) => { store.setState({ transcripts: new Map([["s1", events]]) }); inbox.reconcile(); };
  return { store, inbox, setEvents };
}

describe("notification inbox", () => {
  it("silently reconstructs old unresolved requests and keeps them waiting after reading", () => {
    const h = harness();
    h.setEvents([question(), event(2, "permission_request", { requestId: "p1", tool: "ExitPlanMode" })]);
    expect(h.inbox.getSnapshot()).toHaveLength(2);
    h.inbox.markRead(h.inbox.getSnapshot().map((entry) => entry.id));
    expect(h.inbox.getSnapshot().every((entry) => entry.read && entry.waiting)).toBe(true);
    expect(attentionCount(h.inbox.getSnapshot())).toBe(2);
    h.inbox.clearRead();
    expect(h.inbox.getSnapshot()).toHaveLength(2);
  });
  it("retires answered and withdrawn requests independently, including overlapping questions", () => {
    const h = harness();
    const events = [question(), question(2, "q2"), event(3, "permission_request", { requestId: "p1", tool: "Bash" })];
    h.setEvents(events);
    h.setEvents([...events, event(4, "question_answered", { requestId: "q2" }), event(5, "permission_withdrawn", { requestId: "p1" })]);
    expect(h.inbox.getSnapshot()).toHaveLength(1);
    expect(h.inbox.getSnapshot()[0].kind).toBe("question");
    h.setEvents([...events, event(6, "question_answered", { requestId: "q1" }), event(7, "question_answered", { requestId: "q2" }), event(8, "approval_resolved", { requestId: "p1" })]);
    expect(h.inbox.getSnapshot()).toHaveLength(0);
  });
  it("keeps approval decisions and question answers in their own request channels", () => {
    const h = harness();
    const ask = question(1, "shared-id");
    const permission = event(2, "permission_request", { requestId: "shared-id", tool: "Bash" });
    h.setEvents([ask, permission, event(3, "approval_resolved", { requestId: "shared-id" })]);
    expect(h.inbox.getSnapshot()).toMatchObject([{ kind: "question", waiting: true }]);
    h.setEvents([ask, permission, event(4, "question_answered", { requestId: "shared-id" })]);
    expect(h.inbox.getSnapshot()).toMatchObject([{ kind: "approval", waiting: true }]);
  });
  it("keeps only the latest unfinished plan, clears a completed plan and ignores subagent plans", () => {
    const h = harness();
    const plan = event(1, "plan", { entries: [{ content: "Plant flowers", status: "pending" }] });
    h.setEvents([plan, event(2, "plan", { entries: [{ content: "Subagent work", status: "pending" }], subagentId: "child" })]);
    expect(h.inbox.getSnapshot()).toMatchObject([{ kind: "plan", body: "Plant flowers", waiting: false }]);
    h.setEvents([plan, event(3, "plan", { entries: [{ content: "Plant flowers", status: "completed" }] })]);
    expect(h.inbox.getSnapshot()).toHaveLength(0);
  });
  it("reuses background task interpretation and removes a job when it finishes", () => {
    const h = harness();
    const events = [event(1, "tool_call", { toolCallId: "c1", name: "mcp__cadre__assets__generate" }), event(2, "tool_result", { toolCallId: "c1", output: { id: "job1", status: "running", label: "Draw a flower" } })];
    h.setEvents(events);
    expect(h.inbox.getSnapshot()).toMatchObject([{ kind: "task", body: "Draw a flower" }]);
    h.setEvents([...events, event(3, "tool_call", { toolCallId: "c2", name: "mcp__cadre__assets__status" }), event(4, "tool_result", { toolCallId: "c2", output: { id: "job1", status: "completed" } })]);
    expect(h.inbox.getSnapshot()).toHaveLength(0);
  });
  it("persists read state and activity across restarts without duplicating replay", async () => {
    let document: string | undefined;
    const config = { ...emptyConfigStore, read: async () => document, write: async (_name: string, body: string) => { document = body; } };
    const h = harness();
    await h.inbox.load(config);
    h.setEvents([question()]);
    h.inbox.activity({ id: "task-done-1", title: "Finished", body: "All done", kind: "done" }, { contextId: "local", sessionId: "s1" });
    h.inbox.markRead(h.inbox.getSnapshot().map((entry) => entry.id));
    // Read after the serialized config writer has drained.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const restored = new NotificationInbox(h.store);
    await restored.load(config);
    restored.reconcile();
    expect(restored.getSnapshot()).toHaveLength(2);
    expect(restored.getSnapshot().every((entry) => entry.read)).toBe(true);
    expect(attentionCount(restored.getSnapshot())).toBe(1);
  });
  it("keeps a saved request and its read state while an incomplete replay has not reached the ask", async () => {
    const h = harness();
    h.setEvents([question()]);
    h.inbox.markRead(h.inbox.getSnapshot().map((entry) => entry.id));
    const saved = JSON.stringify({ version: 1, entries: h.inbox.getSnapshot() });
    h.store.setState({ transcripts: new Map([["s1", []]]) });
    const restored = new NotificationInbox(h.store);
    await restored.load({ ...emptyConfigStore, read: async () => saved });
    expect(restored.getSnapshot()).toMatchObject([{ kind: "question", read: true, waiting: true }]);
    h.store.setState({ transcripts: new Map([["s1", [question()]]]) });
    restored.reconcile();
    expect(restored.getSnapshot()).toMatchObject([{ kind: "question", read: true, waiting: true }]);
    expect(restored.getSnapshot()).toHaveLength(1);
  });
  it("does not resurrect an answered persisted request on startup", async () => {
    const h = harness();
    h.setEvents([question()]);
    const config = { ...emptyConfigStore, read: async () => JSON.stringify({ version: 1, entries: h.inbox.getSnapshot() }) };
    h.setEvents([question(), event(2, "question_answered", { requestId: "q1" })]);
    const restored = new NotificationInbox(h.store);
    await restored.load(config);
    expect(restored.getSnapshot()).toHaveLength(0);
  });
  it("keeps workspace and session identities separate and excludes automated sessions", () => {
    const h = harness();
    h.setEvents([question()]);
    h.store.setState({ active: { contextId: "other" } });
    h.setEvents([question()]);
    expect(h.inbox.getSnapshot()).toHaveLength(2);
    expect(new Set(h.inbox.getSnapshot().map((entry) => entry.id)).size).toBe(2);
    const auto = harness();
    auto.store.setState({ sessions: new Map([["s1", summary("s1", { automated: true })]]) });
    auto.setEvents([question()]);
    expect(auto.inbox.getSnapshot()).toHaveLength(0);
  });
  it("retires derived requests after a witnessed session disappears from its roster", () => {
    const h = harness();
    h.setEvents([question()]);
    h.store.setState({ sessions: new Map(), transcripts: new Map() });
    h.inbox.reconcile();
    expect(h.inbox.getSnapshot()).toHaveLength(0);
    expect(attentionCount(h.inbox.getSnapshot())).toBe(0);
  });
  it("retires a saved request when its roster session disappears before its transcript is reopened", async () => {
    const h = harness();
    h.setEvents([question()]);
    const saved = JSON.stringify({ version: 1, entries: h.inbox.getSnapshot() });
    h.store.setState({ transcripts: new Map() });
    const restored = new NotificationInbox(h.store);
    await restored.load({ ...emptyConfigStore, read: async () => saved });
    expect(restored.getSnapshot()).toHaveLength(1);
    h.store.setState({ sessions: new Map() });
    restored.reconcile();
    expect(restored.getSnapshot()).toHaveLength(0);
  });
  it("does not restore resolved requests when hydration finishes in another workspace", async () => {
    const h = harness();
    const asks = [question(), event(2, "permission_request", { requestId: "p1", tool: "Bash" }), question(3, "q2")];
    h.setEvents(asks);
    const saved = JSON.stringify({ version: 1, entries: h.inbox.getSnapshot() });
    let finish!: (body: string) => void;
    const loading = h.inbox.load({ ...emptyConfigStore, read: async () => new Promise<string>((resolve) => { finish = resolve; }) });
    h.setEvents([...asks, event(4, "question_answered", { requestId: "q1" }), event(5, "approval_resolved", { requestId: "p1" }), event(6, "permission_withdrawn", { requestId: "q2" })]);
    expect(h.inbox.getSnapshot()).toHaveLength(0);
    h.store.setState({ active: { contextId: "other" }, sessions: new Map(), transcripts: new Map() });
    h.inbox.reconcile();
    finish(saved);
    await loading;
    expect(h.inbox.getSnapshot()).toHaveLength(0);
    expect(attentionCount(h.inbox.getSnapshot())).toBe(0);
  });
  it("does not resurrect activity cleared while the saved document is still loading", async () => {
    const h = harness();
    h.inbox.activity({ id: "clear-me", kind: "done", title: "Done", body: "OK" }, { contextId: "local", sessionId: "s1" });
    h.inbox.markRead(["clear-me"]);
    const saved = JSON.stringify({ version: 1, entries: h.inbox.getSnapshot() });
    let finish!: (body: string) => void;
    const loading = h.inbox.load({ ...emptyConfigStore, read: async () => new Promise<string>((resolve) => { finish = resolve; }) });
    h.inbox.clearRead();
    finish(saved);
    await loading;
    expect(h.inbox.getSnapshot()).toHaveLength(0);
  });
  it("ignores malformed persistence and bounds activity history", async () => {
    const h = harness();
    await h.inbox.load({ ...emptyConfigStore, read: async () => '{"version":1,"entries":[null,{"id":"bad"}]}' });
    for (let i = 0; i < 210; i++) h.inbox.activity({ id: `n${i}`, title: "Done", body: "OK", kind: "done" }, { contextId: "local", sessionId: "s1" });
    expect(h.inbox.getSnapshot()).toHaveLength(200);
  });
});
