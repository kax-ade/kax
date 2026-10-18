import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { readerIsScrolling, TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

const MESSAGE: SessionEventMsg = {
  type: "session.event", sessionId: "reader-input", seq: 0, ts: "2026-10-18T10:00:00Z",
  event: { kind: "user_message", data: { text: "a message, so the transcript mounts its viewport" } },
};

/**
 * Who may stop a transcript following its end (`readerIsScrolling`): the reader's own input on
 * *that* transcript, and nothing else. A move with none behind it is a layout clamp, and is put back.
 *
 * The listeners are registered when a transcript mounts, so each case mounts one.
 */

/** Two transcripts' viewports side by side, and a rail dot beside the first, inside its frame. */
function twoPanes() {
  const { container } = render(
    <TranscriptRuntimeProvider sessionId="reader-input" events={[MESSAGE]}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>,
  );
  const frameA = document.createElement("div");
  const viewportA = document.createElement("div");
  viewportA.setAttribute("data-transcript-viewport", "");
  const inside = document.createElement("p");
  viewportA.append(inside);
  const rail = document.createElement("nav");
  const dot = document.createElement("button");
  dot.setAttribute("data-round-dot", "r-1");
  rail.append(dot);
  frameA.append(viewportA, rail);
  const viewportB = document.createElement("div");
  viewportB.setAttribute("data-transcript-viewport", "");
  const composer = document.createElement("textarea");
  container.append(frameA, viewportB, composer);
  return { viewportA, inside, dot, viewportB, composer };
}

afterEach(() => {
  // A press left held by a case would leak into the next one.
  fireEvent.pointerUp(window);
});

describe("readerIsScrolling", () => {
  it("is false with no input, so a move away from the end is taken for a clamp", () => {
    const { viewportA } = twoPanes();
    expect(readerIsScrolling(viewportA, performance.now() + 10_000)).toBe(false);
  });

  it("counts a wheel inside the transcript, for a while", () => {
    const { viewportA, inside } = twoPanes();
    fireEvent.wheel(inside);
    const at = performance.now();
    expect(readerIsScrolling(viewportA, at)).toBe(true);
    expect(readerIsScrolling(viewportA, at + 5_000)).toBe(false);
  });

  it("is per transcript: input on one does not excuse a clamp in another", () => {
    const { viewportA, viewportB, inside } = twoPanes();
    fireEvent.wheel(inside);
    expect(readerIsScrolling(viewportA)).toBe(true);
    expect(readerIsScrolling(viewportB)).toBe(false);
  });

  /** A scrollbar drag can outlast any window: the press holds until it is released. */
  it("holds a pressed pointer until it is released", () => {
    const { viewportA } = twoPanes();
    fireEvent.pointerDown(viewportA);
    const later = performance.now() + 60_000;
    expect(readerIsScrolling(viewportA, later)).toBe(true);
    fireEvent.pointerUp(window);
    expect(readerIsScrolling(viewportA, performance.now() + 60_000)).toBe(false);
  });

  it("counts a press on the round rail for the transcript it drives, including a click alone", () => {
    const { viewportA, viewportB, dot } = twoPanes();
    fireEvent.click(dot);
    expect(readerIsScrolling(viewportA)).toBe(true);
    expect(readerIsScrolling(viewportB)).toBe(false);
  });

  it("does not count typing, or input anywhere else", () => {
    const { viewportA, composer } = twoPanes();
    fireEvent.keyDown(composer, { key: "ArrowUp" });
    fireEvent.wheel(document.body);
    fireEvent.pointerDown(composer);
    fireEvent.pointerUp(window);
    expect(readerIsScrolling(viewportA)).toBe(false);
  });

  it("counts a scroll key aimed at the transcript", () => {
    const { viewportA, inside } = twoPanes();
    fireEvent.keyDown(inside, { key: "PageUp" });
    expect(readerIsScrolling(viewportA)).toBe(true);
  });
});

describe("a press that is never released here", () => {
  /** Dragged out of the window and let go elsewhere: losing the window is letting go. */
  it("stops holding when the window loses focus", () => {
    const { viewportA } = twoPanes();
    fireEvent.pointerDown(viewportA);
    expect(readerIsScrolling(viewportA, performance.now() + 60_000)).toBe(true);
    fireEvent.blur(window);
    expect(readerIsScrolling(viewportA, performance.now() + 60_000)).toBe(false);
  });

  it("does not hold a transcript that has left the page", () => {
    const { viewportA } = twoPanes();
    fireEvent.pointerDown(viewportA);
    viewportA.remove();
    expect(readerIsScrolling(viewportA, performance.now() + 60_000)).toBe(false);
  });
});
