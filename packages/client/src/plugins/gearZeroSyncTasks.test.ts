import { afterEach, expect, it, vi } from "vitest";
import { GearZeroSyncTasks, dismissSyncNotice, focusSyncProject, getSyncNotices, clearSyncFocus, syncFolderProject, focusSyncEnvironment, syncEnvironment, ackSyncFocus } from "./gearZeroSyncTasks.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";

const identity = { contextId: "local", machineId: "machine", workspacePath: "/games", pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", instanceId: "closed-frame" };
const state: State = { projectId: "one", operation: "op", action: "upload", accountId: "owner", server: "https://server", title: "Game",
  phase: "finalizing", serverJob: "job", serverStatus: "committing", log: [], conflicts: [], configured: true, build: { kind: "static", outputDir: "." } };
const envelope = (s: State, active: boolean) => ({ ok: true, value: { state: s, active } });
let monitor: GearZeroSyncTasks;
afterEach(() => { monitor?.dispose(); vi.useRealTimers(); });

it.each(["pull", "download"] as const)("notifies once when %s finishes after the frame closes", async action => {
  vi.useFakeTimers();
  const pulling = { ...state, action, phase: "downloading", serverJob: undefined, serverStatus: undefined };
  const ready = { ...pulling, phase: "ready", localSyncResult: { operationId: "op", action, path: "/games/pond", head: "cloud-head", completedAt: 1789132422541,
    changes: { added: ["new.gd"], modified: ["main.gd"], deleted: ["old.gd"] } } };
  const call = vi.fn(async () => envelope(ready, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  monitor.observe(identity, "task.start", { project: "pond" }, envelope(pulling, true));
  await vi.advanceTimersByTimeAsync(3000);
  expect(call).toHaveBeenCalledWith(identity, "task.poll", { project: "pond", environment: state.server });
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.message).toBe(`${action === "pull" ? "拉取" : "下载"}完成：新增 {0}、修改 {1}、删除 {2}`);
  expect(getSyncNotices()[0]?.messageValues).toEqual([1, 1, 1]);
  expect(getSyncNotices()[0]?.expiresAt).toBe(Date.now() + 8000);
  dismissSyncNotice(getSyncNotices()[0]!.key);
  monitor.observe(identity, "task.poll", { project: "pond" }, envelope(ready, false));
  await vi.advanceTimersByTimeAsync(10000);
  expect(getSyncNotices()).toEqual([]);
});

it("restores attention for interrupted pulls but does not reannounce old completed pulls", () => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  const local = { ...state, action: "pull", serverJob: undefined, serverStatus: undefined };
  monitor.observe(identity, "project.inspect", {}, envelope({ ...local, phase: "ready" }, false));
  expect(getSyncNotices()).toHaveLength(0);
  monitor.observe(identity, "project.inspect", {}, envelope({ ...local, phase: "interrupted" }, false));
  expect(getSyncNotices()[0]?.message).toBe("同步需要处理");
  expect(getSyncNotices()[0]?.expiresAt).toBeUndefined();
});

it.each([
  { phase: "interrupted" }, { phase: "cancelled" }, { phase: "ready", recoveryRequired: true },
  { phase: "ready", localApplyStatus: "pending" as const }, { phase: "ready", error: "write failed" },
])("does not announce pull success for $phase with unfinished local work", patch => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  const pulling = { ...state, action: "pull", serverJob: undefined, serverStatus: undefined, phase: "applying" };
  monitor.observe(identity, "task.start", {}, envelope(pulling, true));
  monitor.observe(identity, "task.poll", {}, envelope({ ...pulling, ...patch }, false));
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]?.expiresAt).toBeUndefined();
  expect(getSyncNotices()[0]?.message).not.toContain("完成");
});

it("reports no-op pulls and keeps identical operation names separate across environments", () => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  for (const server of [state.server, "https://prod"]) {
    const pulling: State = { ...state, server, action: "pull", serverJob: undefined, serverStatus: undefined, phase: "applying",
      localSyncResult: { operationId: "op", action: "pull", path: "/games", head: "head", completedAt: 1, changes: { added: [], modified: [], deleted: [] } } };
    monitor.observe(identity, "task.start", { environment: server }, envelope(pulling, true));
    monitor.observe(identity, "task.poll", { environment: server }, envelope({ ...pulling, phase: "ready" }, false));
  }
  expect(getSyncNotices()).toHaveLength(2);
  expect(getSyncNotices().every(n => n.message === "拉取完成，文件已一致，无需修改")).toBe(true);
});

it.each(["help.resume", "help.project"])("%s in the lobby keeps delivery notifications on the returned project", async method => {
  vi.useFakeTimers();
  const delivery = { ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery", workspacePath: "/games/help" };
  const lobby = { ...delivery, contributionId: "cadre.gear-zero-help.editor", workspacePath: undefined };
  const call = vi.fn(async () => envelope({ ...state, phase: "ready", serverStatus: "ready" }, false));
  monitor = new GearZeroSyncTasks(call, () => true);
  if (method === "help.project") monitor.observe(delivery, "task.start", { project: "." }, envelope(state, true));
  const observed = { ...envelope(state, true), value: { ...envelope(state, true).value, path: "/games/help" } };
  for (let attempt = 0; attempt < (method === "help.resume" ? 2 : 1); ++attempt) {
    monitor.observe(lobby, method, { requestId: "request", environment: state.server }, observed);
    await vi.advanceTimersByTimeAsync(3000);
    expect(call).toHaveBeenLastCalledWith(delivery, "task.poll", { project: ".", environment: state.server });
    expect(getSyncNotices()).toHaveLength(1);
    expect(getSyncNotices()[0]).toMatchObject({ identity: delivery, project: ".", message: "私有试玩已就绪" });
    dismissSyncNotice(getSyncNotices()[0]!.key);
  }
});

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
  focusSyncProject(identity, notice.project);
  const reply = monitor.observe(identity, "task.poll", { project: ".", environment: state.server }, envelope({ ...state, operation: undefined }, false)) as { value: { focusProject: string } };
  expect(reply.value.focusProject).toBe("games/pond");
  const consumed = monitor.observe(identity, "task.poll", { project: ".", environment: state.server }, envelope({ ...state, operation: undefined }, false)) as { value: { focusProject?: string } };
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
  monitor.observe(direct, "task.poll", { project: ".", environment: state.server }, envelope(state, true));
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
  monitor.observe(identity, "task.poll", { project: ".", environment: state.server }, envelope({ ...state, phase: "interrupted" }, false));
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
  focusSyncProject(identity, "selected-child");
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

it("logout clears both packages only in that environment", () => {
  vi.useFakeTimers();
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  const help = { ...identity, pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.delivery" };
  const ready = { ...state, phase: "interrupted" };
  monitor.observe(identity, "task.start", { environment: state.server }, envelope(ready, false));
  monitor.observe(help, "task.start", { environment: state.server }, envelope(ready, false));
  monitor.observe(identity, "task.start", { environment: "https://prod" }, envelope({ ...ready, server: "https://prod" }, false));
  expect(getSyncNotices()).toHaveLength(3);
  monitor.observe(help, "auth.logout", { environment: state.server }, { ok: true, value: { connected: false } });
  expect(getSyncNotices()).toHaveLength(1);
  expect(getSyncNotices()[0]!.server).toBe("https://prod");
});


it("retains a folder selection across status readers and clears only a failed open", () => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  expect(syncFolderProject("/repo", "/repo/games/pond")).toBe("games/pond");
  expect(syncFolderProject("/repo/", "/repo/")).toBe(".");
  expect(() => syncFolderProject("/repo", "/another/pond")).toThrow();
  const request = focusSyncProject(identity, syncFolderProject("/repo", "/repo/games/pond"), "download");
  const status = () => monitor.observe(identity, "status", {}, { ok: true, value: {} }) as { value: Record<string, unknown> };
  expect(status().value).toMatchObject({ selectedProject: "games/pond", selectedFlow: "download", flowRequest: request });
  expect(status().value.flowRequest).toBe(request);
  const newer = focusSyncProject(identity, "games/cube", "upload");
  clearSyncFocus(identity, request);
  expect(status().value.flowRequest).toBe(newer);
  clearSyncFocus(identity, newer);
  expect(status().value.selectedFlow).toBeUndefined();
});


it("keeps a notice environment until its flow is acknowledged and then retires navigation", () => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  focusSyncEnvironment(identity, "production");
  const request = focusSyncProject(identity, "pond", "download");
  focusSyncEnvironment(identity, "staging"); // an older open frame polls its own environment
  expect(syncEnvironment(identity)).toBe("production");
  const first = monitor.observe(identity, "status", {}, { ok: true, value: {} }) as { value: Record<string, unknown> };
  expect(first.value).toMatchObject({ focusEnvironment: "production", flowRequest: request });
  ackSyncFocus(identity, request);
  const ack = monitor.observe(identity, "status", {}, { ok: true, value: {} }) as { value: Record<string, unknown> };
  expect(ack.value.selectedFlow).toBeUndefined();
  expect(ack.value.selectedProject).toBe("pond");
});


it("a failed open keeps the last project inspected by another frame", () => {
  monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  const idle = { ...state, operation: null, phase: "idle", serverJob: undefined };
  monitor.observe(identity, "project.inspect", { project: "original" }, envelope(idle, false));
  let request = focusSyncProject(identity, "requested", "download");
  clearSyncFocus(identity, request);
  const selected = () => (monitor.observe(identity, "status", {}, { ok: true, value: {} }) as { value: Record<string, unknown> }).value.selectedProject;
  expect(selected()).toBe("original");
  request = focusSyncProject(identity, "requested", "download");
  monitor.observe(identity, "project.inspect", { project: "newer-choice" }, envelope(idle, false));
  clearSyncFocus(identity, request);
  expect(selected()).toBe("newer-choice");
});
