import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INACTIVE, resetWindowChromeForTest, type WindowChrome } from "../../platform/windowChrome.js";
import { DragSpacer } from "./DragSpacer.js";
import { WindowControls } from "./WindowControls.js";

const host = {
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  startDragging: vi.fn(async () => {}),
  isMaximized: vi.fn(async () => false),
  isFullscreen: vi.fn(async () => false),
};

function chrome(over: Partial<WindowChrome> = {}): void {
  resetWindowChromeForTest(
    { ...INACTIVE, active: true, right: ["minimize", "maximize", "close"], doubleClick: "maximize", ...over },
    host,
  );
}

afterEach(() => {
  resetWindowChromeForTest();
  for (const fn of Object.values(host)) fn.mockClear();
});

function spacer(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>("[aria-hidden]")!;
}

describe("DragSpacer", () => {
  it("starts a drag on a plain primary press on itself", () => {
    chrome();
    const { container } = render(<DragSpacer />);
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 1 });
    expect(host.startDragging).toHaveBeenCalledTimes(1);
  });

  it("ignores other buttons and modified presses", () => {
    chrome();
    const { container } = render(<DragSpacer />);
    fireEvent.mouseDown(spacer(container), { button: 2, detail: 1 });
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 1, ctrlKey: true });
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 1, shiftKey: true });
    expect(host.startDragging).not.toHaveBeenCalled();
  });

  it("ignores a press that landed on a child", () => {
    chrome();
    const { container } = render(<DragSpacer />);
    const child = document.createElement("span");
    spacer(container).appendChild(child);
    fireEvent.mouseDown(child, { button: 0, detail: 1 });
    expect(host.startDragging).not.toHaveBeenCalled();
  });

  it.each([
    ["maximize", "toggleMaximize"],
    ["minimize", "minimize"],
  ] as const)("runs the %s double-click action on the second press", (doubleClick, method) => {
    chrome({ doubleClick });
    const { container } = render(<DragSpacer />);
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 2 });
    expect(host[method]).toHaveBeenCalledTimes(1);
    expect(host.startDragging).not.toHaveBeenCalled();
  });

  it("does nothing on a double-click set to none", () => {
    chrome({ doubleClick: "none" });
    const { container } = render(<DragSpacer />);
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 2 });
    expect(host.toggleMaximize).not.toHaveBeenCalled();
    expect(host.minimize).not.toHaveBeenCalled();
    expect(host.startDragging).not.toHaveBeenCalled();
  });

  it("is a plain spacer outside a frameless window", () => {
    const { container } = render(<DragSpacer />);
    expect(container.querySelector("[data-drag-spacer]")).toBeNull();
    fireEvent.mouseDown(spacer(container), { button: 0, detail: 1 });
    expect(host.startDragging).not.toHaveBeenCalled();
  });

  /*
    A chat header hoisted into a lower group (stacked buddy layout) sits in the middle of the window,
    where its spacer is a gap and nothing more.
  */
  it("drags nothing from a spacer below the editor column's top", () => {
    chrome();
    const { container } = render(<div data-editor-column><DragSpacer /></div>);
    const column = container.querySelector<HTMLElement>("[data-editor-column]")!;
    const el = spacer(container);
    const at = (top: number) => ({ top, left: 0, right: 100, bottom: top + 40, width: 100, height: 40, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    column.getBoundingClientRect = () => at(6);
    el.getBoundingClientRect = () => at(400);
    fireEvent.mouseDown(el, { button: 0, detail: 1 });
    expect(host.startDragging).not.toHaveBeenCalled();
    el.getBoundingClientRect = () => at(6);
    fireEvent.mouseDown(el, { button: 0, detail: 1 });
    expect(host.startDragging).toHaveBeenCalledTimes(1);
  });

  it("drags nothing when asked not to", () => {
    chrome();
    const { container } = render(<DragSpacer drag={false} />);
    expect(container.querySelector("[data-drag-spacer]")).toBeNull();
  });
});

describe("WindowControls", () => {
  it("draws the side's buttons in the host's order", () => {
    chrome({ left: ["close", "minimize"], right: ["maximize"] });
    render(<WindowControls side="left" />);
    const order = [...document.querySelectorAll("[data-window-button]")].map((b) => b.getAttribute("data-window-button"));
    expect(order).toEqual(["close", "minimize"]);
  });

  it("calls the matching window verb", () => {
    chrome();
    render(<WindowControls side="right" />);
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    fireEvent.click(screen.getByRole("button", { name: "Maximize" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(host.minimize).toHaveBeenCalledTimes(1);
    expect(host.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it("offers Restore while maximized", () => {
    chrome({ maximized: true });
    render(<WindowControls side="right" />);
    expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Maximize" })).toBeNull();
  });

  it("draws nothing for native buttons, an empty side, or a browser", () => {
    chrome({ native: true, left: ["close", "minimize", "maximize"] });
    const native = render(<WindowControls side="left" />);
    expect(native.container.innerHTML).toBe("");
    native.unmount();
    chrome({ right: [] });
    const empty = render(<WindowControls side="right" />);
    expect(empty.container.innerHTML).toBe("");
    empty.unmount();
    resetWindowChromeForTest();
    const browser = render(<WindowControls side="right" />);
    expect(browser.container.innerHTML).toBe("");
  });
});
