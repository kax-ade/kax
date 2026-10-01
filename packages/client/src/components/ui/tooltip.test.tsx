import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Tooltip, TOOLTIP_HIDE_DELAY_MS, TOOLTIP_SHOW_DELAY_MS } from "./tooltip.js";

/**
 * The tooltip primitive (#1079).
 *
 * The delays are the subject rather than an implementation detail: "short delay before showing,
 * quick hide" is what stops a label strobing as the pointer crosses a row of controls, and a test
 * that did not jump the deadline would assert the opposite of it.
 */
beforeEach(() => {
  /*
    `shouldAdvanceTime`, not a bare `useFakeTimers`: Radix's Popover drives its own mount, focus and
    dismissal on timers, so a frozen clock hangs it -- and every case in the file after it. This is
    the same instrument `ComposerModelPicker.test.tsx` uses on Radix's Select, for the same reason.
  */
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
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
});
