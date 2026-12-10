import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Popover, PopoverAnchor, PopoverContent } from "./popover.js";
import { Tooltip, TOOLTIP_HIDE_DELAY_MS, TOOLTIP_SHOW_DELAY_MS } from "./tooltip.js";

const onOpenChange = vi.fn();

/**
 * The tooltip primitive (#1079).
 *
 * The delays are the subject rather than an implementation detail: "short delay before showing,
 * quick hide" is what stops a label strobing as the pointer crosses a row of controls, and a test
 * that did not jump the deadline would assert the opposite of it.
 */
beforeEach(() => {
  /*
    `shouldAdvanceTime`, not a bare `useFakeTimers`: user-event's own pointer and keyboard steps are
    scheduled on timers, so a frozen clock hangs them. (This file once said the same of Radix's
    Popover, which the label was built on until it stopped being a dismissable layer.)
  */
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
  onOpenChange.mockReset();
});

/** Let `ms` pass, running the microtasks the label's state update schedules on the way. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const setup = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });

describe("Tooltip", () => {
  it("shows a real label on hover, and not before the delay", async () => {
    const user = setup();
    render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    expect(screen.queryByRole("tooltip")).toBeNull();

    await user.hover(screen.getByRole("button", { name: "Copy" }));
    // Still nothing: a label that appeared instantly would strobe as the pointer swept the row.
    await advance(TOOLTIP_SHOW_DELAY_MS - 50);
    expect(screen.queryByRole("tooltip")).toBeNull();

    await advance(100);
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Copy message");
  });

  it("shows on keyboard focus without the hover delay", async () => {
    const user = setup();
    render(
      <Tooltip label="Branch in new chat">
        <button type="button">Branch</button>
      </Tooltip>,
    );
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Branch" }));
    // Focus is not a sweep: a keyboard user who has arrived should not wait out a pointer's delay.
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Branch in new chat");
  });

  it("can be restricted to hover, so focus does not reopen or hold the label", async () => {
    const user = setup();
    render(<Tooltip label="Round summary" hoverOnly><button type="button">Round</button></Tooltip>);
    const button = screen.getByRole("button", { name: "Round" });

    await user.tab();
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("tooltip")).toBeNull();

    await user.hover(button);
    await advance(TOOLTIP_SHOW_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Round summary");

    // A mouse click leaves the trigger focused. Hover-only labels must still close when the pointer
    // leaves, rather than letting that focus keep the card open.
    act(() => button.focus());
    await user.unhover(button);
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).toBeNull();

    await user.hover(button);
    await advance(TOOLTIP_SHOW_DELAY_MS + 10);
    await user.click(button);
    await user.unhover(button);
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("hides on blur", async () => {
    const user = setup();
    render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    await user.tab();
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    await user.tab();
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("hides on pointer leave", async () => {
    const user = setup();
    render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    await user.hover(screen.getByRole("button", { name: "Copy" }));
    await advance(TOOLTIP_SHOW_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    await user.unhover(screen.getByRole("button", { name: "Copy" }));
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("stays open when the pointer moves from the trigger onto the tooltip, then hides on leave", async () => {
    const user = setup();
    render(
      <Tooltip label="/work/cadre/README.md" dismissOnPointerLeave>
        <button type="button">README.md</button>
      </Tooltip>,
    );
    const trigger = screen.getByRole("button", { name: "README.md" });
    await user.hover(trigger);
    await advance(TOOLTIP_SHOW_DELAY_MS + 10);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toBe("/work/cadre/README.md");

    // Pointer leaves trigger and enters tooltip within the hide delay: stays open.
    fireEvent.pointerLeave(trigger);
    fireEvent.pointerEnter(tooltip);
    await advance(TOOLTIP_HIDE_DELAY_MS + 50);
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    // Pressing inside the tooltip (e.g., to select text) does not dismiss it.
    fireEvent.pointerDown(tooltip);
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    // Pointer leaves the tooltip: closes after the hide delay.
    fireEvent.pointerLeave(tooltip);
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("dismisses opted-in icon labels after pointer leave even when a click kept focus", async () => {
    const user = setup();
    render(<Tooltip label="Retry" dismissOnPointerLeave><button type="button">Retry</button></Tooltip>);
    const button = screen.getByRole("button", { name: "Retry" });
    await user.click(button);
    await advance(TOOLTIP_SHOW_DELAY_MS + 10);
    expect(screen.getByRole("tooltip").textContent).toBe("Retry");
    await user.unhover(button);
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps the label up while the control is still focused, after the pointer leaves", async () => {
    /*
      The two channels are independent. A pointer that passes over a focused control and leaves
      again is not the user asking the label to go away -- they are still on the control, by
      keyboard, and the label vanishing under a passing pointer is the bug.
    */
    const user = setup();
    render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    const button = screen.getByRole("button", { name: "Copy" });
    await user.tab();
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Copy message");

    await user.hover(button);
    await user.unhover(button);
    await advance(TOOLTIP_HIDE_DELAY_MS + 10);
    // Still focused, so still labelled.
    expect(document.activeElement).toBe(button);
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Copy message");
  });

  it("closes on a press elsewhere, even one that keeps focus where it was", async () => {
    /*
      A control that prevents its mousedown keeps focus on ours, so blur never comes; without the
      press closing it, the label would stay up after the pointer had gone somewhere else entirely.
    */
    render(
      <>
        <Tooltip label="Copy message">
          <button type="button">Copy</button>
        </Tooltip>
        <div data-testid="elsewhere" onMouseDown={(event) => event.preventDefault()} />
      </>,
    );
    act(() => screen.getByRole("button", { name: "Copy" }).focus());
    expect(screen.queryByRole("tooltip")).not.toBeNull();

    fireEvent.pointerDown(screen.getByTestId("elsewhere"));

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy" }));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("stays up on a press on its own control", async () => {
    render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    act(() => screen.getByRole("button", { name: "Copy" }).focus());
    fireEvent.pointerDown(screen.getByRole("button", { name: "Copy" }));
    expect(screen.queryByRole("tooltip")).not.toBeNull();
  });

  /*
    **One Escape takes the label and whatever it sits in.** The label used to be a Radix popover --
    a dismissable layer -- so inside another popover it was the topmost layer and the first Escape
    closed only it, leaving the card up for a second press. The label is no layer now, so the outer
    popover is the topmost one and closes on the first press.
  */
  it("lets one Escape close the popover it sits in, not just itself", async () => {
    const user = setup();
    render(
      <Popover open onOpenChange={onOpenChange}>
        <PopoverAnchor><span>anchor</span></PopoverAnchor>
        <PopoverContent aria-label="card">
          <Tooltip label="Pin project">
            <button type="button">Pin</button>
          </Tooltip>
        </PopoverContent>
      </Popover>,
    );
    await act(async () => { screen.getByRole("button", { name: "Pin" }).focus(); });
    expect(screen.queryByRole("tooltip")?.textContent).toBe("Pin project");

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("drops its pending timer on unmount", async () => {
    const user = setup();
    const { unmount } = render(
      <Tooltip label="Copy message">
        <button type="button">Copy</button>
      </Tooltip>,
    );
    await user.hover(screen.getByRole("button", { name: "Copy" }));
    // The delayed show is pending -- that is the whole point of the delay.
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();
    // A timer that outlives its component fires `setOpen` on a gone tree. The row unmounts whenever
    // the transcript virtualises it away, so this is reached in ordinary scrolling, not only in a
    // teardown. Asserted as a count because that is the difference: without the effect's cleanup the
    // timer is still queued here and the assertion fails.
    expect(vi.getTimerCount()).toBe(0);
  });
  it("renders children unwrapped when label is undefined or empty", () => {
    const { rerender } = render(
      <Tooltip label={undefined}>
        <button type="button">Plain</button>
      </Tooltip>,
    );
    expect(screen.getByRole("button", { name: "Plain" }).closest("[data-tooltip-anchor]")).toBeNull();

    rerender(
      <Tooltip label="">
        <button type="button">Plain</button>
      </Tooltip>,
    );
    expect(screen.getByRole("button", { name: "Plain" }).closest("[data-tooltip-anchor]")).toBeNull();
  });
});

describe("the anchor", () => {
  it("carries a marker and its label, readable without a hover", () => {
    render(<Tooltip label="Close"><button type="button" aria-label="close">x</button></Tooltip>);
    const anchor = screen.getByRole("button", { name: "close" }).closest("[data-tooltip-anchor]");
    expect(anchor?.getAttribute("data-tooltip-label")).toBe("Close");
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
