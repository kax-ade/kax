import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
type Listener = (event: { payload: unknown }) => void;
const listeners = vi.hoisted(() => new Map<string, Listener>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: Listener) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  }),
}));
const hostWindow = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  isFullscreen: vi.fn(async () => false),
  onResized: vi.fn(async () => () => {}),
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  startDragging: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => hostWindow }));

import {
  INACTIVE,
  chromeFromQuery,
  getWindowChrome,
  refreshWindowState,
  resetWindowChromeForTest,
  startWindowChrome,
  windowActions,
} from "./windowChrome.js";

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  resetWindowChromeForTest();
  invoke.mockReset();
  listeners.clear();
  window.history.replaceState(null, "", "/");
});

describe("outside Tauri", () => {
  it("is inactive without a query parameter, and asks the host nothing", () => {
    startWindowChrome();
    expect(getWindowChrome()).toEqual(INACTIVE);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("takes the scenario harness's layout from the query", () => {
    window.history.replaceState(null, "", "/?windowChrome=right");
    startWindowChrome();
    expect(getWindowChrome()).toMatchObject({ active: true, right: ["minimize", "maximize", "close"], left: [] });
  });

  it("window actions are no-ops with no host window", async () => {
    await windowActions().startDragging();
    expect(hostWindow.startDragging).not.toHaveBeenCalled();
  });
});

describe("chromeFromQuery", () => {
  it("names four layouts and nothing else", () => {
    expect(chromeFromQuery("?windowChrome=right")).toMatchObject({ left: [], right: ["minimize", "maximize", "close"], native: false });
    expect(chromeFromQuery("?windowChrome=left")).toMatchObject({ left: ["close", "minimize", "maximize"], right: [], native: false });
    expect(chromeFromQuery("?windowChrome=both")).toMatchObject({ left: ["close"], right: ["minimize", "maximize"] });
    expect(chromeFromQuery("?windowChrome=mac")).toMatchObject({ left: ["close", "minimize", "maximize"], native: true });
    expect(chromeFromQuery("?windowChrome=sideways")).toBeUndefined();
    expect(chromeFromQuery("")).toBeUndefined();
  });
});

describe("inside Tauri", () => {
  function enterTauri() {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  }

  it("applies the host's answer, and a later change replaces it", async () => {
    enterTauri();
    window.history.replaceState(null, "", "/?windowChrome=mac");
    invoke.mockResolvedValueOnce({ left: [], right: ["close"], native: false, doubleClick: "maximize" });
    startWindowChrome();
    await vi.waitFor(() => expect(getWindowChrome()).toMatchObject({ active: true, right: ["close"], native: false }));
    // The query never overrides a real window.
    expect(getWindowChrome().left).toEqual([]);
    await vi.waitFor(() => expect(listeners.has("window-chrome-changed")).toBe(true));
    listeners.get("window-chrome-changed")!({ payload: { left: ["close"], right: [], native: false, doubleClick: "none" } });
    expect(getWindowChrome()).toMatchObject({ left: ["close"], right: [], doubleClick: "none" });
  });

  it("keeps a layout change that lands while the first answer is on its way", async () => {
    enterTauri();
    let answer!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    startWindowChrome();
    await vi.waitFor(() => expect(listeners.has("window-chrome-changed")).toBe(true));
    listeners.get("window-chrome-changed")!({ payload: { left: ["close"], right: [], native: false, doubleClick: "maximize" } });
    answer({ left: [], right: ["minimize", "maximize", "close"], native: false, doubleClick: "maximize" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getWindowChrome().left).toEqual(["close"]);
  });

  it("wires the window before it draws a button", async () => {
    enterTauri();
    invoke.mockResolvedValueOnce({ left: [], right: ["close"], native: false, doubleClick: "maximize" });
    startWindowChrome();
    await vi.waitFor(() => expect(getWindowChrome().active).toBe(true));
    await windowActions().close();
    expect(hostWindow.close).toHaveBeenCalledTimes(1);
  });

  it("keeps the newest maximize answer when two arrive out of order", async () => {
    let resolveFirst!: (value: boolean) => void;
    hostWindow.isMaximized
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(async () => true);
    resetWindowChromeForTest({ ...INACTIVE, active: true }, hostWindow);
    const first = refreshWindowState();
    const second = refreshWindowState();
    await second;
    expect(getWindowChrome().maximized).toBe(true);
    resolveFirst(false);
    await first;
    expect(getWindowChrome().maximized).toBe(true);
  });

  it("routes window actions to the host window", async () => {
    resetWindowChromeForTest({ ...INACTIVE, active: true }, hostWindow);
    await windowActions().toggleMaximize();
    expect(hostWindow.toggleMaximize).toHaveBeenCalledTimes(1);
  });
});
