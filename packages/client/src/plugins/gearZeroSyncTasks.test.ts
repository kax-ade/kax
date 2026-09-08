import { afterEach, expect, it, vi } from "vitest";
import { GearZeroSyncTasks, dismissSyncNotice, focusSyncProject, getSyncNotices } from "./gearZeroSyncTasks.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";

const identity = { contextId: "local", machineId: "machine", workspacePath: "/games", pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.editor", instanceId: "closed-frame" };
const state: State = { projectId: "one", operation: "op", action: "upload", accountId: "owner", server: "https://server", title: "Game",
  phase: "finalizing", serverJob: "job", serverStatus: "committing", log: [], conflicts: [], configured: true, build: { kind: "static", outputDir: "." } };
const envelope = (s: State, active: boolean) => ({ ok: true, value: { state: s, active } });
let monitor: GearZeroSyncTasks;
afterEach(() => { monitor?.dispose(); vi.useRealTimers(); });

it("continues after iframe disposal, notifies once and reopens the exact child project", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope({ ...state, phase: "ready", serverStatus: "ready", serverJob: undefined, localApplyStatus: "applied" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", { project: "games/pond" }, envelope(state, true));
  // No more frame calls: only the host-owned timer remains.
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "games/pond" });
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.message).toBe("私有试玩已就绪");
  await vi.advanceTimersByTimeAsync(15000);
  expect(call).toHaveBeenCalledTimes(1);
  const notice = getSyncNotices()[0]!;
  focusSyncProject(identity, notice.project);
  const reply = monitor.observe(identity, "task.poll", { project: "." }, envelope({ ...state, operation: undefined }, false)) as { value: { focusProject: string } };
  expect(reply.value.focusProject).toBe("games/pond");
  dismissSyncNotice(notice.key);
  expect(getSyncNotices()).toEqual([]);
});

it("resuming the same operation can report completion after an interruption", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope({ ...state, phase: "ready", serverStatus: "ready", localApplyStatus: "local_changes" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", { project: "." }, envelope({ ...state, phase: "interrupted" }, false));
  expect(getSyncNotices()[0]?.message).toBe("同步需要处理");
  monitor.observe(identity, "task.start", { project: ".", action: "resume" }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.message).toContain("本地同步需要处理");
});

it("never follows a changed account or operation and pauses when its context is unavailable", async () => {
  vi.useFakeTimers();
  let available = false;
  const call = vi.fn(async () => envelope({ ...state, accountId: "different", phase: "ready" }, false));
  monitor = new GearZeroSyncTasks(call, () => available);
  monitor.observe(identity, "task.start", { project: "." }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).not.toHaveBeenCalled();
  available = true;
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(getSyncNotices()).toEqual([]);
  await vi.advanceTimersByTimeAsync(10000);
  expect(call).toHaveBeenCalledTimes(1);
});

it("deduplicates the same project opened from parent and direct workspaces", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope({ ...state, phase: "ready", serverStatus: "ready" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.poll", { project: "pond" }, envelope(state, true));
  monitor.observe({ ...identity, workspacePath: "/games/pond" }, "task.poll", { project: "." }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.project).toBe("pond");
});

it("a direct account switch removes previous account tasks and notices", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope(state, true));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", { project: "." }, envelope(state, true));
  monitor.observe(identity, "task.start", { project: "old" }, envelope({ ...state, operation: "old", phase: "interrupted" }, false));
  expect(getSyncNotices()).toHaveLength(1);
  monitor.observe(identity, "auth.poll", {}, { ok: true, value: { id: "new-owner", name: "New owner" } });
  monitor.observe(identity, "task.poll", { project: "." }, envelope({ ...state, phase: "interrupted" }, false));
  await vi.advanceTimersByTimeAsync(30000);
  expect(call).not.toHaveBeenCalled();
  expect(getSyncNotices()).toEqual([]);
});

it("a status sent before authentication cannot undo a newer account", async () => {
  vi.useFakeTimers();
  const next = { ...state, accountId: "new-owner", operation: "new-op" };
  const call = vi.fn(async () => envelope(next, true));
  monitor = new GearZeroSyncTasks(call, () => true);
  const generation = monitor.generation(identity);
  monitor.observe(identity, "auth.poll", {}, { ok: true, value: { id: "new-owner" } });
  monitor.observe(identity, "task.start", { project: "." }, envelope(next, true));
  monitor.observe(identity, "status", {}, { ok: true, value: { connected: true, accountId: "owner" } }, generation);
  monitor.observe(identity, "task.poll", { project: "old" }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "." });
  expect(getSyncNotices()).toEqual([]);
});
