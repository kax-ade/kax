import { useSyncExternalStore } from "react";

/**
 * The frameless window's chrome, as the page sees it (frameless design, 2026-10-27).
 *
 * The desktop window has no native title bar. On Windows and Linux the page draws minimize /
 * maximize / close itself; on macOS the real traffic lights stay and the page only keeps room for
 * them. Which buttons go on which side comes from the host (`src-tauri/src/window_chrome.rs`), and
 * this module is the one place in the page that knows about it: everything else reads
 * {@link useWindowChrome} and calls {@link windowActions}.
 *
 * **Outside Tauri nothing is active**, and that is the browser contract: no drag areas, no drawn
 * buttons, no reserved space. The one exception is the `?windowChrome=` query parameter, which the
 * scenario harness uses to put a layout on screen without a host (`right`, `left`, `both`, `mac`).
 * It is honoured only where there is no host, so it cannot override a real window. Adding
 * `&windowMaximized=1` draws that layout maximized.
 */
export type ChromeButton = "minimize" | "maximize" | "close";
export type DoubleClickAction = "maximize" | "minimize" | "none";

export const MAC_TITLE_BAR_HEIGHT = 48;

export interface WindowChrome {
  /** Whether the window is frameless at all. False in a browser tab. */
  active: boolean;
  left: ChromeButton[];
  right: ChromeButton[];
  /** The OS draws the buttons (macOS); the page only reserves room for them. */
  native: boolean;
  doubleClick: DoubleClickAction;
  maximized: boolean;
  fullscreen: boolean;
}

export const INACTIVE: WindowChrome = {
  active: false,
  left: [],
  right: [],
  native: false,
  doubleClick: "none",
  maximized: false,
  fullscreen: false,
};

const ALL: ChromeButton[] = ["minimize", "maximize", "close"];

/** The layout the scenario harness asked for, or undefined for anything it does not name. */
export function chromeFromQuery(search: string): WindowChrome | undefined {
  const params = new URLSearchParams(search);
  const value = params.get("windowChrome");
  // `&windowMaximized=1` draws the maximized layout, which a browser tab cannot otherwise reach.
  const base = { ...INACTIVE, active: true, doubleClick: "maximize" as const, maximized: params.get("windowMaximized") === "1" };
  switch (value) {
    case "right": return { ...base, right: [...ALL] };
    case "left": return { ...base, left: ["close", "minimize", "maximize"] };
    case "both": return { ...base, left: ["close"], right: ["minimize", "maximize"] };
    case "mac": return { ...base, left: ["close", "minimize", "maximize"], native: true };
    default: return undefined;
  }
}

/** The host's answer (`window_chrome`), in the page's shape. */
interface HostChrome {
  left: ChromeButton[];
  right: ChromeButton[];
  native: boolean;
  doubleClick: DoubleClickAction;
}

const CHANGED_EVENT = "window-chrome-changed";

let state: WindowChrome = INACTIVE;
const listeners = new Set<() => void>();
let started = false;
let stopHost: (() => void) | undefined;
/** Bumped by every maximize/fullscreen refresh; only the newest answer is applied. */
let refreshSeq = 0;
type HostWindow = {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  startDragging(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullscreen(): Promise<boolean>;
};
let hostWindow: HostWindow | undefined;

function set(next: WindowChrome): void {
  state = next;
  for (const listener of listeners) listener();
}

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function applyHost(host: HostChrome): void {
  set({ ...state, active: true, left: host.left, right: host.right, native: host.native, doubleClick: host.doubleClick });
}

/**
 * Ask the window whether it is maximized and fullscreen, and keep the answer only if no later
 * question has been asked since. Two rapid resizes can answer out of order, and a stale "not
 * maximized" would leave the restore button showing maximize.
 */
export async function refreshWindowState(): Promise<void> {
  const target = hostWindow;
  if (!target) return;
  const seq = ++refreshSeq;
  const [maximized, fullscreen] = await Promise.all([target.isMaximized(), target.isFullscreen()]);
  if (seq !== refreshSeq) return;
  if (maximized !== state.maximized || fullscreen !== state.fullscreen) set({ ...state, maximized, fullscreen });
}

/**
 * Resolve the chrome once. Idempotent, and safe to call anywhere: outside Tauri it reads the query
 * parameter and stops there.
 */
export function startWindowChrome(): void {
  if (started) return;
  started = true;
  if (!inTauri()) {
    const fromQuery = typeof location === "undefined" ? undefined : chromeFromQuery(location.search);
    if (fromQuery) set(fromQuery);
    return;
  }
  let cancelled = false;
  const disposers: (() => void)[] = [];
  stopHost = () => {
    cancelled = true;
    for (const dispose of disposers) dispose();
  };
  void (async () => {
    const [{ invoke }, { listen }, { getCurrentWindow }] = await Promise.all([
      import("@tauri-apps/api/core"),
      import("@tauri-apps/api/event"),
      import("@tauri-apps/api/window"),
    ]);
    if (cancelled) return;
    /*
      The window first, so a button is never drawn before it can act: `applyHost` is what makes them
      render. Then the change event, before the snapshot, so a Linux layout change landing between
      the two is heard rather than lost - a later event simply overwrites the snapshot.
    */
    const current = getCurrentWindow() as unknown as HostWindow & { onResized(handler: () => void): Promise<() => void> };
    hostWindow = current;
    let changed = false;
    disposers.push(await listen<HostChrome>(CHANGED_EVENT, (event) => {
      changed = true;
      applyHost(event.payload);
    }));
    const snapshot = await invoke<HostChrome>("window_chrome");
    if (!changed) applyHost(snapshot);
    disposers.push(await current.onResized(() => void refreshWindowState()));
    await refreshWindowState();
  })().catch((error: unknown) => {
    // A broken bridge leaves the window frameless with nothing drawn, which is worth hearing about.
    console.error("[cadre] window chrome did not resolve", error);
  });
}

export function useWindowChrome(): WindowChrome {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
    () => state,
  );
}

export function getWindowChrome(): WindowChrome {
  return state;
}

/** The window verbs the drawn buttons and drag areas need. No-ops where there is no host window. */
export function windowActions(): Pick<HostWindow, "minimize" | "toggleMaximize" | "close" | "startDragging"> {
  const target = hostWindow;
  const call = (run: (w: HostWindow) => Promise<void>) => {
    if (!target) return Promise.resolve();
    return run(target).catch((error: unknown) => console.error("[cadre] window action failed", error));
  };
  return {
    minimize: () => call((w) => w.minimize()),
    toggleMaximize: () => call((w) => w.toggleMaximize()),
    close: () => call((w) => w.close()),
    startDragging: () => call((w) => w.startDragging()),
  };
}

/** Where the macOS traffic lights go: CSS px from the window's top-left. A no-op off macOS. */
export function setTrafficLightInset(x: number, y: number): void {
  if (!inTauri() || !state.native) return;
  void import("@tauri-apps/api/core")
    .then(({ invoke }) => invoke("set_traffic_light_inset", { x, y }))
    .catch((error: unknown) => console.error("[cadre] traffic-light inset failed", error));
}

/** Tests only: put the module back to before {@link startWindowChrome}, or force a state. */
export function resetWindowChromeForTest(next: WindowChrome = INACTIVE, host?: HostWindow): void {
  stopHost?.();
  stopHost = undefined;
  started = false;
  refreshSeq = 0;
  hostWindow = host;
  set(next);
}
