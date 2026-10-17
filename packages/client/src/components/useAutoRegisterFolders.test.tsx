import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { DiscoveredFolder } from "./session-list.js";

const detected = vi.hoisted(() => ({ folders: [] as DiscoveredFolder[] }));
const imported = vi.hoisted(() => ({ calls: [] as DiscoveredFolder[][] }));
vi.mock("./workspacePages/StartActions.js", () => ({ useDiscoveredLocalFolders: () => detected.folders }));
vi.mock("./localFolders.js", () => ({
  importLocalFolders: vi.fn(async (folders: DiscoveredFolder[]) => {
    imported.calls.push([...folders]);
    return { added: [], already: [], failed: [] };
  }),
}));

const { autoRegisterKey, foldersToAutoRegister, useAutoRegisterFolders } = await import("./useAutoRegisterFolders.js");

const API: DiscoveredFolder = { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-09" };
const NOTES: DiscoveredFolder = { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-09" };

function harness() {
  const store = createSessionStore();
  store.getState().setConnection("connected");
  const wrapper = ({ children }: { children: ReactNode }) =>
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>{children}</AppProvider>;
  return { store, wrapper };
}

beforeEach(() => {
  // Each store saves its settings; a fresh one must not read the last test's switch back.
  localStorage.clear();
  detected.folders = [API, NOTES];
  imported.calls = [];
});

describe("foldersToAutoRegister", () => {
  it("offers nothing while the switch is off", () => {
    expect(foldersToAutoRegister([API, NOTES], { enabled: false, handled: [] })).toEqual([]);
  });
  it("offers each folder once", () => {
    expect(foldersToAutoRegister([API, NOTES], { enabled: true, handled: [autoRegisterKey(API)] })).toEqual([NOTES]);
  });
});

describe("useAutoRegisterFolders", () => {
  it("registers nothing while the setup is still to be shown, or open", async () => {
    const { store, wrapper } = harness();
    expect(store.getState().quickSetup.state).toBe("pending");
    const view = renderHook(() => useAutoRegisterFolders(), { wrapper });
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    store.getState().setQuickSetupActive(true);
    view.rerender();
    await Promise.resolve();
    expect(imported.calls).toEqual([]);
  });

  it("is on out of the box, and registers every detected folder once the setup closes", async () => {
    const { store, wrapper } = harness();
    expect(store.getState().autoRegisterFolders).toBe(true);
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imported.calls).toEqual([[API, NOTES]]));
    expect(store.getState().autoRegisteredFolders).toEqual([autoRegisterKey(API), autoRegisterKey(NOTES)]);
  });

  it("registers nothing when turned off, so the local workspace stays empty", async () => {
    const { store, wrapper } = harness();
    store.getState().setAutoRegisterFolders(false);
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(imported.calls).toEqual([]);
    expect(store.getState().autoRegisteredFolders).toEqual([]);
  });

  it("registers a folder detected later, and never one it already handled", async () => {
    const { store, wrapper } = harness();
    store.getState().markAutoRegistered([autoRegisterKey(API)]);
    store.getState().setQuickSetup({ version: 1, state: "completed" });
    detected.folders = [API];
    const view = renderHook(() => useAutoRegisterFolders(), { wrapper });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(imported.calls).toEqual([]);
    detected.folders = [API, NOTES];
    view.rerender();
    await waitFor(() => expect(imported.calls).toEqual([[NOTES]]));
  });
});
