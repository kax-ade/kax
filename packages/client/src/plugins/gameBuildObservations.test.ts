import { describe, expect, it } from "vitest";
import { createSessionStore } from "../store/store.js";
import { observeBuildProject } from "./gameBuildObservations.js";
import type { SessionSummary } from "@cadre/protocol";
const identity = { pluginId: "cadre.game-build", contributionId: "cadre.game-build.editor", contextId: "local", machineId: "m1", instanceId: "tab" };
const session = (sessionId: string, cwd: string, patch: Partial<SessionSummary> = {}) => ({ sessionId, name: sessionId, machineId: "m1", cwd, vendor: "codex", state: "running", status: "idle", startedAt: "2026-11-06T00:00:00Z", lastSeq: 0, ...patch }) as SessionSummary;
describe("build board actual observations", () => {
  it("reads only this project's actual sessions and selected-chat children, never claiming delivery or judged health", async () => {
    const store = createSessionStore(); store.setState({ sessions: new Map([["chat", session("chat", "/games/a")], ["other", session("other", "/games/b")], ["alien", session("alien", "/games/a", { machineId: "m2" })], ["worker", session("worker", "/worktrees/branch", { parentSessionId: "chat" })]]), transcripts: new Map(), machines: new Map([["m1", { machineId: "m1", name: "Mac", online: true, lastSeenAt: "2026-11-06T00:00:00Z", capabilities: ["codex"] }]]) });
    const calls: string[] = [];
    const answer = await observeBuildProject({ getState: store.getState, readVcsSummary: async id => { calls.push(id); return { repo: { commits: [{ sha: "a".repeat(40), shortSha: "aaaaaaa", subject: "Actual commit", author: "Owner", at: "2026-11-06T00:00:00Z" }], commitsTruncated: false } }; } }, identity, "/games/a", "chat");
    expect(answer.sessions.map(row => row.sessionId)).toEqual(["chat"]); expect(answer.workers.map(row => row.sessionId)).toEqual(["worker"]); expect(calls).toEqual(["chat"]);
    expect(answer.versions[0]?.subject).toBe("Actual commit"); expect(answer.currentHead).toBeNull(); expect(answer.judge).toBe("unavailable"); expect(answer.nativeEvidence).toBe("unavailable");
  });
  it("refuses a selected session outside its saved project before any repository read", async () => {
    const store = createSessionStore(); store.setState({ sessions: new Map([["other", session("other", "/games/b")]]) }); let called = false;
    await expect(observeBuildProject({ getState: store.getState, readVcsSummary: async () => { called = true; } }, identity, "/games/a", "other")).rejects.toThrow(/project/); expect(called).toBe(false);
  });
  it("reports a repository-read failure and an absent completeness flag honestly", async () => {
    const store = createSessionStore(); store.setState({ sessions: new Map([["chat", session("chat", "/games/a")]]) });
    const answer = await observeBuildProject({ getState: store.getState, readVcsSummary: async () => { throw new Error("offline"); } }, identity, "/games/a", "chat");
    expect(answer.versions).toEqual([]); expect(answer.versionsComplete).toBe(false); expect(answer.versionsError).toContain("offline"); expect(answer.history).toBe("unread");
  });
});

it("keeps an explicitly selected older chat in the bounded project picker", async () => {
  const store = createSessionStore(); store.setState({ sessions: new Map(Array.from({ length: 35 }, (_, index) => { const id = `chat-${index}`; return [id, session(id, "/games/a", { startedAt: new Date(index * 1000).toISOString() })]; })) });
  const answer = await observeBuildProject({ getState: store.getState, readVcsSummary: async () => ({ notRepo: true }) }, identity, "/games/a", "chat-0");
  expect(answer.sessions).toHaveLength(32); expect(answer.sessions.some(each => each.sessionId === "chat-0")).toBe(true); expect(answer.omittedSessions).toBe(3);
});
