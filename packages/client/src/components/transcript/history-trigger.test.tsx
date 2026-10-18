import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * The top of the scrollback, which used to be a dead end.
 *
 * `start === 0` means the window is showing the oldest message this client holds — and for a live
 * session that is not the oldest message in the conversation: the daemon's replay ring holds 1000
 * events and evicts from the front, and the mirror's first read of the transcript takes the last
 * 1 MiB. The scroll listener therefore stopped there, and the older 95% of a long conversation was
 * unreachable by any client. It is now a fetch trigger; see `session.history`.
 *
 * Its own small file rather than a block in `Transcript.test.tsx`: CI shards by file, and that one
 * is already the largest in the directory.
 */

function evt(seq: number, text: string): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts: "2026-06-08T10:00:00Z",
    event: { kind: "user_message", data: { text } },
  };
}

/**
 * A viewport with real metrics, because jsdom gives every element zero.
 *
 * All three matter, and getting one wrong makes the test pass for the wrong reason: with the
 * defaults `scrollHeight - scrollTop - clientHeight` is `0`, which is inside `AT_BOTTOM_PX`, so the
 * listener takes its at-the-bottom exit and nothing downstream of it ever runs.
 */
function scrollToTop(container: HTMLElement): void {
  const viewport = container.querySelector<HTMLElement>("[data-transcript-viewport]");
  if (!viewport) throw new Error("the transcript rendered no viewport");
  Object.defineProperty(viewport, "scrollHeight", { value: 4000, configurable: true });
  Object.defineProperty(viewport, "clientHeight", { value: 400, configurable: true });
  Object.defineProperty(viewport, "scrollTop", { value: 0, configurable: true, writable: true });
  // The reader's own gesture, as a real scroll-up always has one. Without it a move away from the end
  // over content whose height changed is a layout clamp, which the transcript answers by following
  // the end instead (`readerScrollInput` in `Transcript.tsx`).
  fireEvent.wheel(viewport);
  fireEvent.scroll(viewport);
}

describe("transcript history trigger", () => {
  /** **The dead end becomes a request.** Delete the `start === 0` branch and this goes red. */
  it("asks for older history when the reader reaches the top of what is held", () => {
    const onReachedStart = vi.fn();
    const { container } = render(
      <TranscriptRuntimeProvider
        events={[evt(0, "the oldest thing held"), evt(1, "and the newest")]}
        sessionId="s-1"
        onReachedStart={onReachedStart}
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );

    expect(onReachedStart).not.toHaveBeenCalled();
    scrollToTop(container);
    expect(onReachedStart).toHaveBeenCalled();
  });

  /**
   * A reader sitting at the **bottom** is not reading history, whatever is on their screen.
   *
   * The same exit that stops the window growing under a tail-follow, and it has to come first: a
   * window of two short messages is shorter than the viewport, so the top of it is visible from the
   * bottom of it.
   */
  it("does not ask while the reader is at the end", () => {
    const onReachedStart = vi.fn();
    const { container } = render(
      <TranscriptRuntimeProvider events={[evt(0, "hello")]} sessionId="s-1" onReachedStart={onReachedStart}>
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );

    const viewport = container.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    // Pinned to the end: nothing between the scroll offset and the bottom.
    Object.defineProperty(viewport, "scrollHeight", { value: 4000, configurable: true });
    Object.defineProperty(viewport, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(viewport, "scrollTop", { value: 3600, configurable: true });
    fireEvent.scroll(viewport);
    expect(onReachedStart).not.toHaveBeenCalled();
  });

  /**
   * A transcript with nothing behind it — the archive reader, and every fixture — must not need a
   * callback. The optional call is what keeps this component free of a controller dependency.
   */
  it("is a no-op with no handler, rather than a crash at the top of the scrollback", () => {
    const { container } = render(
      <TranscriptRuntimeProvider events={[evt(0, "hello")]} sessionId="s-1">
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    expect(() => scrollToTop(container)).not.toThrow();
  });
});
