import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { DiscoveredFolder } from "./session-list.js";
import type { Verdict } from "./folderVetting.js";
import { closeWorkspacePage, openImportProjects, resetWorkspacePage } from "./workspacePages/route.js";

const detected = vi.hoisted(() => ({ folders: [] as DiscoveredFolder[] }));
/**
 * Every import the hook asks for, by folder. `hold` makes the next import wait until `release()`, so a
 * test can change the world in the middle of a pass.
 */
const imports = vi.hoisted(() => ({
  calls: [] as string[],
  hold: false,
  waiting: [] as (() => void)[],
  release() { this.waiting.splice(0).forEach((resolve) => resolve()); },
}));
vi.mock("./workspacePages/StartActions.js", () => ({ useDiscoveredLocalFolders: () => detected.folders }));
vi.mock("./localFolders.js", () => ({
  importLocalFolders: vi.fn(async (folders: DiscoveredFolder[]) => {
    imports.calls.push(...folders.map((folder) => folder.path));
    if (imports.hold) await new Promise<void>((resolve) => imports.waiting.push(resolve));
    return { added: [], already: [], failed: [] };
  }),
}));

const { autoRegisterKey, foldersToAutoRegister, useAutoRegisterFolders } = await import("./useAutoRegisterFolders.js");

const API: DiscoveredFolder = { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-09" };
const NOTES: DiscoveredFolder = { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-09" };

/** A store for an install whose setup has been offered and closed, connected to its local engine. */
/** A daemon that vets every folder as ordinary, so the cases below are about the hook's other rules. */
const ORDINARY: Partial<Controller> = {
  vetFolders: async (_machineId: string, paths: readonly string[]) => paths.map((path) => ({ path })),
};

function harness({ setupDone = true, controller = ORDINARY } = {}) {
  const store = createSessionStore();
  store.getState().setConnection("connected");
  if (setupDone) store.getState().setQuickSetup({ version: 1, state: "completed" });
  const wrapper = ({ children }: { children: ReactNode }) =>
    <AppProvider value={{ store, controller: controller as unknown as Controller }}>{children}</AppProvider>;
  return { store, wrapper };
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(() => {
  // Each store saves its settings; a fresh one must not read the last test's switch back.
  localStorage.clear();
  detected.folders = [API, NOTES];
  imports.calls = [];
  imports.hold = false;
  imports.waiting = [];
  // No page open: a case that opened one and failed must not hold the next case's passes.
  resetWorkspacePage();
});

describe("foldersToAutoRegister", () => {
  it("offers nothing while the switch is off", () => {
    expect(foldersToAutoRegister([API, NOTES], { enabled: false, handled: [] })).toEqual([]);
  });
  it("offers each folder once", () => {
    expect(foldersToAutoRegister([API, NOTES], { enabled: true, handled: [autoRegisterKey(API)] })).toEqual([NOTES]);
  });
  /** Discovery names a group after whichever of its sessions came first, so the spelling can move. */
  /** #1382: only a folder the machine judged ordinary; one still being asked about waits. */
  it("offers only folders vetted as ordinary", () => {
    const TEMP: DiscoveredFolder = { ...NOTES, path: "/tmp/x" };
    const HOME: DiscoveredFolder = { ...NOTES, path: "/Users/me" };
    const verdicts: Record<string, Verdict> = {
      [API.path]: { path: API.path },
      [TEMP.path]: { path: TEMP.path, caution: "temp" },
      [HOME.path]: { path: HOME.path, refusal: "home" },
      [NOTES.path]: undefined,
    };
    expect(foldersToAutoRegister([API, NOTES, TEMP, HOME], { enabled: true, handled: [], verdict: (folder) => verdicts[folder.path] })).toEqual([API]);
    // No answer came (a deadline, a refusal): unattended registration waits for one.
    expect(foldersToAutoRegister([NOTES], { enabled: true, handled: [], verdict: () => null })).toEqual([]);
  });
  it("knows a folder however its path is spelled", () => {
    const spelled = { ...NOTES, path: "C:\\Work\\Notes\\" };
    expect(foldersToAutoRegister([spelled], { enabled: true, handled: [autoRegisterKey({ ...NOTES, path: "c:/work/notes" })] })).toEqual([]);
  });
});

describe("the switch's default", () => {
  it("is on for a fresh install", () => {
    expect(createSessionStore().getState().autoRegisterFolders).toBe(true);
  });
  /** An install that already had settings chose its imports by hand; it is not switched on silently. */
  it("is off for an install whose settings predate it", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ daemonUrl: "ws://127.0.0.1:7878" }));
    expect(createSessionStore().getState().autoRegisterFolders).toBe(false);
  });
  it("keeps a choice once made", () => {
    createSessionStore().getState().setAutoRegisterFolders(true);
    expect(createSessionStore().getState().autoRegisterFolders).toBe(true);
  });
});

describe("useAutoRegisterFolders", () => {
  it("registers nothing while the setup is still to be shown, or open", async () => {
    const { store, wrapper } = harness({ setupDone: false });
    expect(store.getState().quickSetup.state).toBe("pending");
    const view = renderHook(() => useAutoRegisterFolders(), { wrapper });
    await settle();
    act(() => {
      store.getState().setQuickSetup({ version: 1, state: "completed" });
      store.getState().setQuickSetupActive(true);
    });
    view.rerender();
    await settle();
    expect(imports.calls).toEqual([]);
  });

  /** Turned on from the home page with the setup never shown: the person has seen the switch. */
  it("does not wait for a pending setup once the switch has been set by hand", async () => {
    const { store, wrapper } = harness({ setupDone: false });
    store.getState().setAutoRegisterFolders(false);
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    act(() => store.getState().setAutoRegisterFolders(true));
    await waitFor(() => expect(imports.calls).toEqual(["/work/api", "/work/notes"]));
    expect(store.getState().quickSetup.state).toBe("pending");
    // And a reload keeps that choice, rather than waiting again.
    expect(createSessionStore().getState().autoRegisterChosen).toBe(true);
  });

  /**
   * The Import projects page holds it as the open setup does: the switch is flipped there while
   * folders are chosen, and registering at once would import every folder under the reader's ticks.
   */
  it("registers nothing while the Import projects page is open, and every folder once it closes", async () => {
    resetWorkspacePage();
    openImportProjects();
    const { wrapper } = harness();
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await settle();
    expect(imports.calls).toEqual([]);
    act(() => closeWorkspacePage());
    await waitFor(() => expect(imports.calls).toEqual([API.path, NOTES.path]));
    resetWorkspacePage();
  });

  /** Opened mid-pass: the folder in flight finishes, and the next waits for the page to close. */
  it("stops a pass at the next folder when the Import projects page opens", async () => {
    resetWorkspacePage();
    imports.hold = true;
    const { wrapper } = harness();
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([API.path]));
    act(() => openImportProjects());
    imports.hold = false;
    act(() => imports.release());
    await settle();
    expect(imports.calls).toEqual([API.path]);
    act(() => closeWorkspacePage());
    await waitFor(() => expect(imports.calls).toEqual([API.path, NOTES.path]));
    resetWorkspacePage();
  });

  it("registers every detected folder once the setup closes", async () => {
    const { store, wrapper } = harness();
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([API.path, NOTES.path]));
    expect(store.getState().autoRegisteredFolders).toEqual([autoRegisterKey(API), autoRegisterKey(NOTES)]);
  });

  it("registers nothing when turned off, so the local workspace stays empty", async () => {
    const { store, wrapper } = harness();
    store.getState().setAutoRegisterFolders(false);
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await settle();
    expect(imports.calls).toEqual([]);
    expect(store.getState().autoRegisteredFolders).toEqual([]);
  });

  it("never registers a folder it already handled, such as a project removed since", async () => {
    const { store, wrapper } = harness();
    store.getState().markAutoRegistered([autoRegisterKey(API)]);
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([NOTES.path]));
  });

  /** Turned off mid-pass, the folders after the one in flight are not sent. */
  it("stops a pass at the next folder when the switch is turned off", async () => {
    const { store, wrapper } = harness();
    imports.hold = true;
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([API.path]));
    act(() => store.getState().setAutoRegisterFolders(false));
    imports.hold = false;
    await act(async () => { imports.release(); });
    await settle();
    expect(imports.calls).toEqual([API.path]);
    expect(store.getState().autoRegisteredFolders).toEqual([autoRegisterKey(API)]);
  });

  /**
   * A folder detected while a pass is running gets a pass of its own when that one ends, with nothing
   * else re-rendering: the hook's own pass counter is what wakes it.
   */
  it("takes a folder detected during a pass once that pass ends", async () => {
    const { wrapper } = harness();
    detected.folders = [API];
    imports.hold = true;
    const view = renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([API.path]));
    detected.folders = [API, NOTES];
    view.rerender(); // seen while the first pass is still in flight, so skipped
    imports.hold = false;
    await act(async () => { imports.release(); });
    await waitFor(() => expect(imports.calls).toEqual([API.path, NOTES.path]));
  });
  /**
   * #1382: "import all" took System32, the temp directory and the home directory with it. The hook
   * asks the machine first, and registers only what it judged ordinary -- leaving the rest unhandled,
   * so they stay a choice on the Import projects page.
   */
  it("registers only the folders the machine vetted as ordinary", async () => {
    const TEMP: DiscoveredFolder = { ...NOTES, path: "/tmp/x", name: "x" };
    detected.folders = [API, TEMP, NOTES];
    const vetFolders = vi.fn(async (_machineId: string, paths: readonly string[]) =>
      paths.map((path) => (path === TEMP.path ? { path, caution: "temp" } : path === NOTES.path ? { path, refusal: "home" } : { path })));
    const { store, wrapper } = harness({ controller: { vetFolders } });
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([API.path]));
    await settle();
    expect(imports.calls).toEqual([API.path]);
    expect(vetFolders).toHaveBeenCalledWith("local", [API.path, TEMP.path, NOTES.path]);
    expect(store.getState().autoRegisteredFolders).toEqual([autoRegisterKey(API)]);
  });

  it("waits for the machine's answer before registering anything", async () => {
    let answer: (verdicts: { path: string }[]) => void = () => {};
    const vetFolders = vi.fn(() => new Promise<{ path: string }[]>((resolve) => { answer = resolve; }));
    const { wrapper } = harness({ controller: { vetFolders } });
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await settle();
    expect(imports.calls).toEqual([]);
    await act(async () => { answer([{ path: API.path }, { path: NOTES.path }]); });
    await waitFor(() => expect(imports.calls).toEqual([API.path, NOTES.path]));
  });
  /** A folder it already handled is never registered again, so the machine is not asked about it. */
  it("asks the machine only about folders it could still register", async () => {
    const vetFolders = vi.fn(async (_machineId: string, paths: readonly string[]) => paths.map((path) => ({ path })));
    const { store, wrapper } = harness({ controller: { vetFolders } });
    store.getState().markAutoRegistered([autoRegisterKey(API)]);
    renderHook(() => useAutoRegisterFolders(), { wrapper });
    await waitFor(() => expect(imports.calls).toEqual([NOTES.path]));
    expect(vetFolders.mock.calls.flatMap(([, paths]) => paths)).toEqual([NOTES.path]);
  });
});
