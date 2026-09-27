// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GearZeroSyncNotice } from "./GearZeroSyncNotice.js";
import { GearZeroSyncTasks, getSyncNotices } from "../plugins/gearZeroSyncTasks.js";
import { openPlugin } from "./openPlugin.js";
import type { State } from "@cadre/gear-zero-sync-plugin/contract";

const language = vi.hoisted(() => ({ value: "zh-CN" }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: language.value } }) }));
vi.mock("../react/context.js", () => ({ useSessionState: () => "local", useStoreApi: () => ({}) }));
vi.mock("./openPlugin.js", () => ({ openPlugin: vi.fn(async () => "opened") }));
const identity = { contextId: "local", machineId: "machine", workspacePath: "/games", pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.editor", instanceId: "frame" };
const state: State = { projectId: "one", title: "Game", build: { kind: "static", outputDir: "." }, configured: true,
  action: "pull", operation: "op", server: "https://prod", accountId: "owner", phase: "downloading", log: [], conflicts: [],
  localSyncResult: { operationId: "op", action: "pull", path: "/games/pond", head: "head", completedAt: 1, changes: { added: ["new.gd"], modified: [], deleted: [] } } };
let monitor: GearZeroSyncTasks;
afterEach(() => { cleanup(); monitor?.dispose(); vi.useRealTimers(); vi.clearAllMocks(); language.value = "zh-CN"; });
function complete() {
  monitor.observe(identity, "task.start", { project: "pond" }, { ok: true, value: { state, active: true } });
  monitor.observe(identity, "task.poll", { project: "pond" }, { ok: true, value: { state: { ...state, phase: "ready" }, active: false } });
}

it("translates completion counts and result actions in English", () => {
  language.value = "en";
  vi.useFakeTimers(); monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  complete(); render(<GearZeroSyncNotice />);
  expect(screen.getByTestId("gear-zero-sync-toast").textContent).toContain("Pull complete: 1 added, 0 modified, 0 deleted");
  expect(screen.getByRole("button", { name: "View result" })).toBeDefined();
});

it("shows a new completion above old notices, expires after eight seconds, and retains warnings", () => {
  vi.useFakeTimers(); monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  monitor.observe(identity, "task.start", {}, { ok: true, value: { state: { ...state, operation: "old", phase: "interrupted" }, active: false } });
  complete(); render(<GearZeroSyncNotice />);
  expect(screen.getByTestId("gear-zero-sync-toast").textContent).toContain("拉取完成：新增 1、修改 0、删除 0");
  expect(screen.getByTestId("gear-zero-sync-notice").textContent).toContain("同步需要处理");
  act(() => vi.advanceTimersByTime(7999));
  expect(screen.getByRole("button", { name: "查看结果" })).toBeDefined();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole("status").textContent).toContain("同步需要处理");
  act(() => vi.advanceTimersByTime(30000));
  expect(screen.getByRole("status").textContent).toContain("同步需要处理");
});

it("does not revive an expired completion after a newer completion closes", () => {
  vi.useFakeTimers(); monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  complete(); render(<GearZeroSyncNotice />);
  act(() => vi.advanceTimersByTime(3000));
  act(() => {
    monitor.observe(identity, "task.start", { project: "second" }, { ok: true, value: { state: {
      ...state, projectId: "two", title: "Second", operation: "second", phase: "ready",
      localSyncResult: { ...state.localSyncResult!, operationId: "second" },
    }, active: false } });
  });
  expect(screen.getByTestId("gear-zero-sync-toast").textContent).toContain("Second");
  act(() => vi.advanceTimersByTime(7999));
  expect(screen.getByTestId("gear-zero-sync-toast").textContent).toContain("Second");
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByTestId("gear-zero-sync-toast")).toBeNull();
});

it("expires notices from other contexts without showing them in this workspace", () => {
  vi.useFakeTimers(); monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  monitor.observe({ ...identity, contextId: "other" }, "task.start", {}, { ok: true, value: { state: { ...state, phase: "ready" }, active: false } });
  render(<GearZeroSyncNotice />);
  expect(screen.queryByTestId("gear-zero-sync-toast")).toBeNull();
  expect(getSyncNotices()).toHaveLength(1);
  act(() => vi.advanceTimersByTime(8000));
  expect(getSyncNotices()).toHaveLength(0);
});

it("opens the originating project from the result button and permits manual dismissal", async () => {
  vi.useFakeTimers(); monitor = new GearZeroSyncTasks(vi.fn(), () => true);
  complete(); render(<GearZeroSyncNotice />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "查看结果" })); });
  expect(openPlugin).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ pluginId: "cadre.gear-zero-sync" }), identity, { contextId: "local" });
  expect(getSyncNotices()).toHaveLength(0);
  act(() => { complete(); });
  fireEvent.click(screen.getByRole("button", { name: "关闭同步提醒" }));
  expect(getSyncNotices()).toHaveLength(0);
});
