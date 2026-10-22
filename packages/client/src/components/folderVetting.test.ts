import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { folderKey, isCautioned, isRefused, requestVerdicts, useFolderVerdicts } from "./folderVetting.js";
import type { DiscoveredFolder } from "./session-list.js";

const folder = (machineId: string, path: string): DiscoveredFolder =>
  ({ machineId, path, name: path, sessionCount: 1, lastActiveAt: "2026-10-21" });

function wrapperFor(controller: Partial<Controller>) {
  const store = createSessionStore();
  return ({ children }: { children: ReactNode }) =>
    createElement(AppProvider, { value: { store, controller: controller as Controller }, children });
}

describe("folder verdicts (#1382)", () => {
  it("asks each machine once about its own folders, and hands the answers back by folder", async () => {
    const vetFolders = vi.fn(async (_machineId: string, paths: readonly string[]) =>
      paths.map((path) => (path === "/Users/me" ? { path, refusal: "home" as const } : { path })));
    const folders = [folder("a", "/work/api"), folder("a", "/Users/me"), folder("b", "/srv/game")];
    const { result } = renderHook(() => useFolderVerdicts(folders), { wrapper: wrapperFor({ vetFolders }) });
    await waitFor(() => expect(result.current(folders[2]!)).toEqual({ path: "/srv/game" }));
    expect(vetFolders.mock.calls).toEqual([["a", ["/work/api", "/Users/me"]], ["b", ["/srv/game"]]]);
    expect(isRefused(result.current(folders[1]!))).toBe(true);
    expect(isRefused(result.current(folders[0]!))).toBe(false);
  });

  it("knows a folder however discovery spelled it", async () => {
    const vetFolders = vi.fn(async (_machineId: string, paths: readonly string[]) => paths.map((path) => ({ path, caution: "temp" as const })));
    const { result } = renderHook(() => useFolderVerdicts([folder("a", "C:\\Temp\\x")]), { wrapper: wrapperFor({ vetFolders }) });
    await waitFor(() => expect(isCautioned(result.current(folder("a", "c:/temp/x")))).toBe(true));
    expect(folderKey(folder("a", "C:\\Temp\\x"))).toBe(folderKey(folder("a", "c:/temp/x")));
  });

  it("reads a daemon that cannot answer as no verdict, never as a refusal", async () => {
    const vetFolders = vi.fn(async () => { throw new Error("project.vetFolders a timeout"); });
    const { result } = renderHook(() => useFolderVerdicts([folder("a", "/work/api")]), { wrapper: wrapperFor({ vetFolders }) });
    await waitFor(() => expect(result.current(folder("a", "/work/api"))).toBeNull());
  });

  it("does not trust a verdict about some other path", async () => {
    const controller = { vetFolders: vi.fn(async () => [{ path: "/elsewhere", refusal: "home" as const }]) };
    await act(async () => { requestVerdicts(controller, [folder("a", "/work/api")]); });
    const { result } = renderHook(() => useFolderVerdicts([]), { wrapper: wrapperFor(controller) });
    expect(result.current(folder("a", "/work/api"))).toBeNull();
  });

  it("does not ask again while a question is in flight or freshly answered", async () => {
    const vetFolders = vi.fn(async (_machineId: string, paths: readonly string[]) => paths.map((path) => ({ path })));
    const controller = { vetFolders };
    const folders = [folder("a", "/work/api")];
    requestVerdicts(controller, folders, 0);
    requestVerdicts(controller, folders, 0);
    await act(async () => {});
    requestVerdicts(controller, folders, 1000);
    expect(vetFolders).toHaveBeenCalledTimes(1);
    // Stale after five minutes: a folder can be deleted while the app stays open.
    requestVerdicts(controller, folders, Date.now() + 6 * 60_000);
    expect(vetFolders).toHaveBeenCalledTimes(2);
  });
  it("leaves a folder unjudged when the question could not be sent, and asks again", async () => {
    const vetFolders = vi.fn(async () => { throw new Error("project.vetFolders a was not sent: no connection to this machine"); });
    const controller = { vetFolders };
    await act(async () => { requestVerdicts(controller, [folder("a", "/work/offline")]); });
    const { result } = renderHook(() => useFolderVerdicts([]), { wrapper: wrapperFor(controller) });
    expect(result.current(folder("a", "/work/offline"))).toBeUndefined();
    await act(async () => { requestVerdicts(controller, [folder("a", "/work/offline")]); });
    expect(vetFolders).toHaveBeenCalledTimes(2);
  });

  it("reads a stale verdict as none, so nothing acts on what a folder was", async () => {
    const controller = { vetFolders: vi.fn(async (_m: string, paths: readonly string[]) => paths.map((path) => ({ path }))) };
    await act(async () => { requestVerdicts(controller, [folder("a", "/work/stale")]); });
    const { result } = renderHook(() => useFolderVerdicts([], { freshOnly: true }), { wrapper: wrapperFor(controller) });
    const page = renderHook(() => useFolderVerdicts([]), { wrapper: wrapperFor(controller) });
    expect(result.current(folder("a", "/work/stale"))).toEqual({ path: "/work/stale" });
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6 * 60_000);
    try {
      expect(result.current(folder("a", "/work/stale"))).toBeUndefined();
      // A page keeps the last answer on screen while it is re-asked, rather than dropping it.
      expect(page.result.current(folder("a", "/work/stale"))).toEqual({ path: "/work/stale" });
    } finally {
      vi.restoreAllMocks();
    }
  });
  it("re-asks a mounted list soon after its verdicts expire, without waiting for discovery to change", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const vetFolders = vi.fn(async (_m: string, paths: readonly string[]) => paths.map((path) => ({ path })));
      const folders = [folder("a", "/work/recheck")];
      renderHook(() => useFolderVerdicts(folders), { wrapper: wrapperFor({ vetFolders }) });
      await act(async () => {});
      expect(vetFolders).toHaveBeenCalledTimes(1);
      await act(async () => { vi.advanceTimersByTime(5 * 60_000 + 30_000); });
      expect(vetFolders).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
