/**
 * The aiming, which is the whole of what can go wrong here.
 *
 * `e2e/no-blank-file.spec.ts` proves the guard actually stops VS Code's handler; it cannot say
 * *which* gestures it stops, because the ones that must survive (a double-click on a tab, a single
 * tap) have effects that are hard to distinguish from a suppressed one. So the DOM shapes are built
 * by hand here and each gesture is checked for reaching a listener installed the way the vendored
 * code installs its own: on the descendant, in the bubble phase.
 */
import { describe, expect, it } from "vitest";

import {
  EMPTY_GROUP_CLASS,
  GESTURE_TAP_EVENT,
  GROUP_CONTAINER_CLASS,
  TABS_CONTAINER_CLASS,
  installNewFileGuard,
  opensBlankFile,
} from "./newFileGuard.js";

/** The host, a group, its tab bar and one tab - the ancestry the real DOM has. */
function buildWorkbench(options: { empty?: boolean } = {}): {
  host: HTMLElement;
  group: HTMLElement;
  tabs: HTMLElement;
  tab: HTMLElement;
} {
  const host = document.createElement("div");
  host.className = "monaco-workbench";
  const group = document.createElement("div");
  group.className = options.empty ? `${GROUP_CONTAINER_CLASS} ${EMPTY_GROUP_CLASS}` : GROUP_CONTAINER_CLASS;
  const tabs = document.createElement("div");
  tabs.className = TABS_CONTAINER_CLASS;
  const tab = document.createElement("div");
  tab.className = "tab";
  tabs.append(tab);
  group.append(tabs);
  host.append(group);
  document.body.append(host);
  return { host, group, tabs, tab };
}

/** Dispatch from `target` and report whether a bubble listener on `listenOn` was reached. */
function reaches(target: Element, listenOn: Element, event: Event): boolean {
  let seen = false;
  const listener = (): void => {
    seen = true;
  };
  listenOn.addEventListener(event.type, listener);
  target.dispatchEvent(event);
  listenOn.removeEventListener(event.type, listener);
  return seen;
}

function dblclick(): Event {
  return new MouseEvent("dblclick", { bubbles: true, cancelable: true });
}

function tap(tapCount: number, initialTarget: EventTarget): Event {
  const event = new Event(GESTURE_TAP_EVENT, { bubbles: true, cancelable: true });
  Object.assign(event, { tapCount, initialTarget });
  return event;
}

describe("installNewFileGuard", () => {
  it("stops a double-click on the background of a tab bar", () => {
    const { host, tabs } = buildWorkbench();
    installNewFileGuard(host);
    expect(reaches(tabs, tabs, dblclick())).toBe(false);
  });

  it("leaves a double-click on a tab alone", () => {
    const { host, tabs, tab } = buildWorkbench();
    installNewFileGuard(host);
    // The vendored per-tab handler listens on the tab; the bar's own handler would also see this
    // one bubble past, and its `e.target === tabsContainer` test is what declines it there.
    expect(reaches(tab, tab, dblclick())).toBe(true);
    expect(reaches(tab, tabs, dblclick())).toBe(true);
  });

  it("stops a double-click anywhere in an empty group", () => {
    const { host, group, tab } = buildWorkbench({ empty: true });
    installNewFileGuard(host);
    expect(reaches(tab, group, dblclick())).toBe(false);
  });

  it("leaves a double-click in a group that holds editors alone", () => {
    const { host, group, tab } = buildWorkbench();
    installNewFileGuard(host);
    expect(reaches(tab, group, dblclick())).toBe(true);
  });

  it("stops a double tap on the background of a tab bar and passes a single one", () => {
    const { host, tabs } = buildWorkbench();
    installNewFileGuard(host);
    expect(reaches(tabs, tabs, tap(2, tabs))).toBe(false);
    // A single tap is how a tab is chosen on a touchscreen, and the vendored handler declines it
    // itself - suppressing it here would break tab selection to fix nothing.
    expect(reaches(tabs, tabs, tap(1, tabs))).toBe(true);
  });

  it("passes a double tap whose gesture began on a tab", () => {
    const { host, tabs, tab } = buildWorkbench();
    installNewFileGuard(host);
    // `initialTarget`, not `target`: the gesture is dispatched on the container either way, so
    // reading `target` would suppress the double-tap that pins a tab.
    expect(reaches(tabs, tabs, tap(2, tab))).toBe(true);
  });

  it("hands the gesture back when disposed", () => {
    const { host, tabs } = buildWorkbench();
    const dispose = installNewFileGuard(host);
    expect(reaches(tabs, tabs, dblclick())).toBe(false);
    dispose();
    expect(reaches(tabs, tabs, dblclick())).toBe(true);
  });
});

describe("opensBlankFile", () => {
  it("ignores a gesture with no element behind it", () => {
    const event = dblclick();
    // `target` is null until dispatch, which is the state a stray synthetic event arrives in.
    expect(opensBlankFile(event)).toBe(false);
  });
});
