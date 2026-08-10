import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LeaseCountdown } from "./LeaseCountdown.js";

describe("LeaseCountdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-06-15T09:30:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the time remaining, not the deadline", () => {
    render(<LeaseCountdown expiresAt="2026-06-15T09:35:00.000Z" />);
    expect(screen.getByLabelText("turn lease").textContent).toContain("5m left");
    expect(screen.getByLabelText("turn lease").textContent).not.toContain("09:35");
  });

  /**
   * The half a pure formatter cannot have: a countdown that renders once is a number that was true
   * when the panel mounted. Without the interval this passes every static assertion above and still
   * shows "45s left" for as long as the session stays open.
   */
  it("advances on its own without a new event", () => {
    render(<LeaseCountdown expiresAt="2026-06-15T09:30:45.000Z" />);
    expect(screen.getByLabelText("turn lease").textContent).toContain("45s left");

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByLabelText("turn lease").textContent).toContain("15s left");

    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(screen.getByLabelText("turn lease").textContent).toContain("expired");
  });

  /**
   * A renewed lease is reflected at once, because `expiresAt` is read on every render rather than
   * captured by the effect. A component that closed over the first deadline would keep counting down
   * to a lease that had already been extended.
   */
  it("follows a renewed deadline", () => {
    const { rerender } = render(<LeaseCountdown expiresAt="2026-06-15T09:30:10.000Z" />);
    act(() => {
      vi.advanceTimersByTime(9_000);
    });
    expect(screen.getByLabelText("turn lease").textContent).toContain("1s left");

    rerender(<LeaseCountdown expiresAt="2026-06-15T09:40:00.000Z" />);
    expect(screen.getByLabelText("turn lease").textContent).toContain("10m left");
    // ...and the tick survives the new prop rather than being dropped with the old effect.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByLabelText("turn lease").textContent).toContain("9m left");
  });

  /**
   * The minute boundary, which is where a stale `now` costs a whole displayed unit.
   *
   * Between ticks `now` is up to a second old, and `Math.ceil` amplifies that: with `now` frozen at
   * `:09.000` while the real clock reads `:09.999`, a deadline exactly 60 s out measures 60.999 s and
   * renders "2m left". The effect's `setNow(Date.now())` on a changed deadline is what makes it "1m".
   */
  it("re-reads the clock on a new deadline, so the minute boundary is not off by one", () => {
    const { rerender } = render(<LeaseCountdown expiresAt="2026-06-15T09:31:00.000Z" />);
    // Nine ticks land at :01..:09, then time moves on without one.
    act(() => {
      vi.advanceTimersByTime(9_999);
    });

    // 60.000s from the *real* clock (09:30:09.999); 60.999s from the last tick's.
    rerender(<LeaseCountdown expiresAt="2026-06-15T09:31:09.999Z" />);
    expect(screen.getByLabelText("turn lease").textContent).toContain("1m left");
  });

  it("renders nothing for a deadline it cannot parse", () => {
    render(<LeaseCountdown expiresAt="" />);
    expect(screen.queryByLabelText("turn lease")).toBeNull();
  });

  /**
   * ...and runs no clock for it either. `SessionPanel` mounts this for any truthy `expiresAt`, so a
   * daemon sending a placeholder used to arm a one-second interval that re-rendered an empty subtree
   * for the life of the session, with nothing on screen to suggest it existed.
   */
  it("arms no timer for a deadline it cannot parse", () => {
    render(<LeaseCountdown expiresAt="soon" />);
    expect(vi.getTimerCount()).toBe(0);
  });

  /** Nor for a lease already gone: "expired" is a fixed answer and needs no clock to keep saying it. */
  it("stops ticking once the lease has expired", () => {
    render(<LeaseCountdown expiresAt="2026-06-15T09:30:05.000Z" />);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(screen.getByLabelText("turn lease").textContent).toContain("expired");
    expect(vi.getTimerCount()).toBe(0);
  });

  /** An unmounted panel must not keep a timer alive - the interval is the whole component. */
  it("stops ticking when it goes away", () => {
    const { unmount } = render(<LeaseCountdown expiresAt="2026-06-15T09:35:00.000Z" />);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
