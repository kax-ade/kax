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
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "games/pond", environment: state.server });
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.message).toBe("私有试玩已就绪");
  await vi.advanceTimersByTimeAsync(15000);
  expect(call).toHaveBeenCalledTimes(1);
  const notice = getSyncNotices()[0]!;
  focusSyncProject(identity, notice.project, notice.environment);
  const reply = monitor.observe(identity, "task.poll", { project: "." }, envelope({ ...state, operation: undefined }, false)) as { value: { focusProject: string } };
  expect(reply.value.focusProject).toBe("games/pond");
  const consumed = monitor.observe(identity, "task.poll", { project: "." }, envelope({ ...state, operation: undefined }, false)) as { value: { focusProject?: string } };
  expect(consumed.value.focusProject).toBeUndefined();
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
  const direct = { ...identity, workspacePath: "/games/pond" };
  monitor.observe(direct, "task.poll", { project: "." }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(getSyncNotices()).toHaveLength(1);
  expect(call).toHaveBeenCalledWith(direct, "task.poll", { project: ".", environment: state.server });
  expect(getSyncNotices()[0]?.project).toBe(".");
});

it("a direct account switch removes previous account tasks and notices", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope(state, true));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", { project: "." }, envelope(state, true));
  monitor.observe(identity, "task.start", { project: "old" }, envelope({ ...state, operation: "old", phase: "interrupted" }, false));
  expect(getSyncNotices()).toHaveLength(1);
  monitor.observe(identity, "auth.poll", { environment: state.server }, { ok: true, value: { id: "new-owner", name: "New owner" } });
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
  const generation = monitor.generation(identity, state.server);
  monitor.observe(identity, "auth.poll", { environment: state.server }, { ok: true, value: { id: "new-owner" } });
  monitor.observe(identity, "task.start", { project: "." }, envelope(next, true));
  focusSyncProject(identity, "selected-child", state.server);
  const status = monitor.observe(identity, "status", { environment: state.server }, { ok: true, value: { connected: true, accountId: "owner" } }, generation) as { value: { selectedProject?: string } };
  expect(status.value.selectedProject).toBe("selected-child");
  monitor.observe(identity, "task.poll", { project: "old" }, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: ".", environment: state.server });
  expect(getSyncNotices()).toEqual([]);
});

it("backs off error envelopes and stops a successful poll without a task", async () => {
  vi.useFakeTimers();
  const call = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: false })
    .mockResolvedValue({ ok: true, value: {} });
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", {}, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(5999);
  expect(call).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(call).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(30000);
  expect(call).toHaveBeenCalledTimes(3);
});

it("retries when the host runtime is temporarily unavailable", async () => {
  vi.useFakeTimers();
  let unavailable = true;
  const call = vi.fn(async () => envelope(state, true));
  monitor = new GearZeroSyncTasks(call, () => {
    if (unavailable) { unavailable = false; throw new Error("runtime not registered"); }
    return true;
  });
  monitor.observe(identity, "task.start", {}, envelope(state, true));
  await vi.advanceTimersByTimeAsync(6000);
  expect(call).toHaveBeenCalledTimes(1);
});

it("a repeated interruption is notified after an explicit resume", () => {
  vi.useFakeTimers();
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  const failed = { ...state, phase: "interrupted", serverStatus: "failed" };
  for (let attempt = 0; attempt < 2; ++attempt) {
    monitor.observe(identity, "task.start", { action: "resume" }, envelope(state, true));
    monitor.observe(identity, "background.poll", {}, envelope(failed, false));
    expect(getSyncNotices()).toHaveLength(1);
    dismissSyncNotice(getSyncNotices()[0]!.key);
  }
});

it.each(["binding", "snapshot", "downloading", "merging", "building", "capturing", "uploading", "applying"])("reports stopped local %s work with an existing job and stops polling it", async phase => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope({ ...state, phase, serverJob: "job", serverStatus: "uploading" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", {}, envelope({ ...state, phase, serverJob: "job", serverStatus: "uploading" }, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(getSyncNotices()[0]?.message).toBe("同步需要处理");
  await vi.advanceTimersByTimeAsync(30000);
  expect(call).toHaveBeenCalledTimes(1);
});

it("does not notify for the cancel the user just requested", () => {
  vi.useFakeTimers();
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  monitor.observe(identity, "task.start", {}, envelope(state, true));
  monitor.observe(identity, "task.cancel", {}, envelope({ ...state, phase: "cancelled", serverJob: undefined, serverStatus: undefined }, false));
  expect(getSyncNotices()).toEqual([]);
});

it("an account change observed by status fences older in-flight status replies", async () => {
  vi.useFakeTimers();
  const next = { ...state, accountId: "new-owner", operation: "new-op" };
  const call = vi.fn(async () => envelope(next, true));
  monitor = new GearZeroSyncTasks(call, () => true);
  const generation = monitor.generation(identity, state.server);
  monitor.observe(identity, "status", { environment: state.server }, { ok: true, value: { connected: true, accountId: "new-owner" } }, generation);
  monitor.observe(identity, "task.start", { project: "." }, envelope(next, true));
  monitor.observe(identity, "status", { environment: state.server }, { ok: true, value: { connected: true, accountId: "owner" } }, generation);
  monitor.observe(identity, "task.poll", { project: "old" }, envelope({ ...state, phase: "interrupted" }, false));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: ".", environment: state.server });
  expect(getSyncNotices()).toEqual([]);
});


it("repeated same-account status keeps legacy tasks without an account field", async () => {
  vi.useFakeTimers();
  const legacy = { ...state, accountId: undefined };
  const call = vi.fn(async () => envelope(legacy, true));
  monitor = new GearZeroSyncTasks(call, () => true);
  const status = { ok: true, value: { connected: true, accountId: "owner" } };
  monitor.observe(identity, "status", { environment: state.server }, status);
  monitor.observe(identity, "task.start", {}, envelope(legacy, true));
  monitor.observe(identity, "status", { environment: state.server }, status);
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledTimes(1);
});

it("reports a stopped completion request as needing resume instead of polling forever", async () => {
  vi.useFakeTimers();
  const call = vi.fn(async () => envelope({ ...state, serverStatus: "uploading" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", {}, envelope(state, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(getSyncNotices()[0]?.message).toBe("同步需要处理");
  await vi.advanceTimersByTimeAsync(30000);
  expect(call).toHaveBeenCalledTimes(1);
});

it("keeps simultaneous environment accounts, background polls and notice destinations independent", async () => {
  vi.useFakeTimers();
  const prod = "https://zero.alayalab.ai", staging = "https://zero-staging.alayalab.ai";
  const prodState = { ...state, server: prod, accountId: "prod-owner", operation: "prod-op" };
  const stageState = { ...state, server: staging, accountId: "stage-owner", operation: "stage-op" };
  const call = vi.fn(async (_identity, _method, params: unknown) => envelope({ ...((params as { environment: string }).environment === prod ? prodState : stageState), phase: "ready", serverStatus: "ready" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  for (const s of [prodState, stageState]) {
    monitor.observe(identity, "status", { environment: s.server }, { ok: true, value: { server: s.server, connected: true, accountId: s.accountId } });
    monitor.observe(identity, "task.start", { project: "pond", environment: s.server }, envelope(s, true));
  }
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "pond", environment: prod });
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "pond", environment: staging });
  expect(getSyncNotices().map(n => n.environment).sort()).toEqual([prod, staging].sort());
  monitor.observe(identity, "auth.logout", { environment: staging }, { ok: true, value: { connected: false } });
  expect(getSyncNotices()).toHaveLength(1);
  const notice = getSyncNotices()[0]!;
  focusSyncProject(identity, notice.project, notice.environment);
  expect(monitor.environment(identity)).toBe(prod);
  const stagePoll = monitor.observe(identity, "task.poll", { environment: staging }, envelope({ ...stageState, accountId: undefined, operation: undefined }, false)) as { value: { focusEnvironment: string; focusProject: string } };
  expect(stagePoll.value.focusEnvironment).toBe(prod);
  expect(stagePoll.value.focusProject).toBe("pond");
  expect(monitor.environment(identity)).toBe(prod);
  monitor.observe(identity, "task.poll", { environment: prod }, envelope({ ...prodState, operation: undefined }, false));
  expect(monitor.environment(identity)).toBeUndefined();
  focusSyncProject(identity, "pond", prod);
  monitor.claimFocus(identity, { project: "pond", environment: staging });
  expect(monitor.environment(identity)).toBe(prod);
  monitor.claimFocus(identity, { project: "pond", environment: prod });
  monitor.observe(identity, "status", { project: "pond", environment: prod }, { ok: false });
  const retry = monitor.observe(identity, "task.poll", { project: "pond", environment: staging }, envelope({ ...stageState, accountId: undefined, operation: undefined }, false)) as { value: { focusEnvironment?: string } };
  expect(retry.value.focusEnvironment).toBeUndefined();
});
