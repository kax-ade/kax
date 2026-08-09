import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMarkdownScrollSync,
  whenImagesSettled,
  type EditorSide,
  type MarkdownScrollSync,
  type SyncSettings,
} from "./syncDriver.js";

/**
 * The loop guard, the clamp and the invalidation - the parts that decide *whether* to convert,
 * which is where a sync breaks in ways the arithmetic tests cannot see.
 *
 * Two things this file is careful about, because both have produced tests in this package that
 * passed while exercising nothing:
 *
 * - **The fake editor is a driven double, not a stub.** `revealLine` actually moves a number and
 *   reports whether it changed and whether it was clamped, and its scroll event has to be emitted
 *   by hand - so a driver that failed to arm a guard has somewhere real to go wrong.
 * - **Every guard assertion has a paired negative.** "The echo was suppressed" is only evidence if
 *   the same event *does* propagate once the guard is gone.
 */

interface Harness {
  sync: MarkdownScrollSync;
  container: HTMLElement;
  /** What the fake editor thinks its top line is; drives the forward direction. */
  editorLine: { value: number };
  /** Every line the driver asked the editor to reveal. */
  revealed: number[];
  emitEditorScroll(): void;
  emitPreviewScroll(): void;
  settings: SyncSettings;
  setEditorOutcome(outcome: { changed: boolean; clamped: boolean }): void;
}

function rect(top: number, height: number): DOMRect {
  return { top, height, bottom: top + height, left: 0, right: 200, width: 200, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
}

function harness(options: { scrollLimit?: number } = {}): Harness {
  const container = document.createElement("div");
  container.innerHTML =
    `<div data-markdown="document">` +
    `<p class="code-line" data-line="0" id="a">a</p>` +
    `<p class="code-line" data-line="10" id="b">b</p>` +
    `<p class="code-line" data-line="20" id="c">c</p>` +
    `</div>`;
  document.body.append(container);
  const content = container.firstElementChild as HTMLElement;

  let scrollTop = 0;
  const limit = options.scrollLimit ?? Number.POSITIVE_INFINITY;
  Object.defineProperty(container, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, Math.min(value, limit));
    },
  });
  container.getBoundingClientRect = () => rect(0, 200);
  content.getBoundingClientRect = () => rect(-scrollTop, 140);
  const boxes: Record<string, [number, number]> = { "#a": [0, 20], "#b": [60, 20], "#c": [120, 20] };
  for (const [selector, [top, height]] of Object.entries(boxes)) {
    const element = content.querySelector<HTMLElement>(selector)!;
    element.getBoundingClientRect = () => rect(top - scrollTop, height);
  }

  const editorLine = { value: 0 };
  const revealed: number[] = [];
  let outcome = { changed: true, clamped: false };
  const editorListeners: Array<() => void> = [];
  const editor: EditorSide = {
    topLine: () => editorLine.value,
    revealLine(line) {
      revealed.push(line);
      return outcome;
    },
    onDidScroll(listener) {
      editorListeners.push(listener);
      return { dispose: () => editorListeners.splice(editorListeners.indexOf(listener), 1) };
    },
    domNode: () => undefined,
  };

  const settings: SyncSettings = { previewFollowsEditor: true, editorFollowsPreview: true };
  const sync = createMarkdownScrollSync({
    preview: { container, content },
    editor,
    settings: () => settings,
    guardMs: 50,
  });

  return {
    sync,
    container,
    editorLine,
    revealed,
    settings,
    emitEditorScroll: () => {
      for (const listener of [...editorListeners]) listener();
    },
    emitPreviewScroll: () => container.dispatchEvent(new Event("scroll")),
    setEditorOutcome: (next) => {
      outcome = next;
    },
  };
}

/** Enough turns of the microtask queue for a MutationObserver and the reflow it coalesces into. */
async function flushMicrotasks(turns = 4): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("the two directions", () => {
  it("moves the preview when the editor scrolls", () => {
    const h = harness();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(60);
    h.sync.dispose();
  });

  it("moves the editor when the preview scrolls", () => {
    const h = harness();
    h.container.scrollTop = 60;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([10]);
    h.sync.dispose();
  });

  it("does neither when its own setting is off", () => {
    const h = harness();
    h.settings.previewFollowsEditor = false;
    h.editorLine.value = 10;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(0);

    h.settings.editorFollowsPreview = false;
    h.container.scrollTop = 60;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    h.sync.dispose();
  });

  it("honours a setting flipped after the pair was built", () => {
    const h = harness();
    h.settings.editorFollowsPreview = false;
    h.container.scrollTop = 60;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    // Read live, not captured at construction: turning it back on must not need a reopen.
    h.settings.editorFollowsPreview = true;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([10]);
    h.sync.dispose();
  });
});

describe("the loop guard", () => {
  /** The whole point: A moving B must not come back through B's own listener and move A again. */
  it("suppresses the echo a programmatic scroll causes", () => {
    const h = harness();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(60);
    // The scroll the assignment above would cause in a real browser.
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    h.sync.dispose();
  });

  it("lets the same event through once the guard has expired", () => {
    const h = harness();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    vi.advanceTimersByTime(51);
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([10]);
    h.sync.dispose();
  });

  /**
   * Two programmatic scrolls in quick succession: the first one's timeout must not release the
   * second one's guard, or the window between 51 ms and 80 ms is unguarded - exactly when a smooth
   * scroll is still settling.
   *
   * **This asserts the property, and the property has two independent guarantors**: `begin()` clears
   * the previous timer before arming a new one, *and* the timeout checks its generation token.
   * Measured: removing either alone leaves this test green, removing both turns it red. That is
   * defence in depth rather than a redundant line - the clear is what makes it true today, the
   * token is what keeps it true if a future path ever arms without clearing - but it is stated here
   * so nobody reads a passing test as evidence that the token is load-bearing on its own.
   */
  it("does not let a stale timeout release a fresh guard", () => {
    const h = harness();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    vi.advanceTimersByTime(30);
    h.editorLine.value = 20;
    h.emitEditorScroll();
    vi.advanceTimersByTime(21); // the first guard's 50 ms have now elapsed
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    vi.advanceTimersByTime(30); // and now the second's have too
    h.emitPreviewScroll();
    expect(h.revealed).toHaveLength(1);
    h.sync.dispose();
  });

  /** A human who scrolls during a programmatic animation wins, immediately - not in 50 ms. */
  it("yields to a wheel event straight away", () => {
    const h = harness();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    h.container.dispatchEvent(new Event("wheel", { bubbles: true }));
    h.container.scrollTop = 120;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([20]);
    h.sync.dispose();
  });

  it("yields to a keydown and to a touchstart too", () => {
    for (const type of ["keydown", "touchstart"]) {
      const h = harness();
      h.editorLine.value = 10;
      h.emitEditorScroll();
      h.container.dispatchEvent(new Event(type, { bubbles: true }));
      h.emitPreviewScroll();
      expect(h.revealed, type).toHaveLength(1);
      h.sync.dispose();
    }
  });
});

describe("the end-of-document clamp", () => {
  /**
   * The container refuses to go past 40px. Reading the position it *did* reach back as a line would
   * report an earlier line and drag the editor backwards - the oscillation that only ever appears
   * at the bottom of a document.
   */
  it("holds the guard when the preview could not go where it was asked", () => {
    const h = harness({ scrollLimit: 40 });
    h.editorLine.value = 20;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(40);
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    // And it stays held: the timeout must not release a guard that is standing in for a clamp.
    vi.advanceTimersByTime(500);
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    // Only a human gets it moving again.
    h.container.dispatchEvent(new Event("wheel", { bubbles: true }));
    h.emitPreviewScroll();
    expect(h.revealed).toHaveLength(1);
    h.sync.dispose();
  });

  it("holds the guard when the editor could not go where it was asked", () => {
    const h = harness();
    h.setEditorOutcome({ changed: true, clamped: true });
    h.container.scrollTop = 120;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([20]);
    vi.advanceTimersByTime(500);
    h.editorLine.value = 4;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(120);
    h.sync.dispose();
  });

  /**
   * A scroll that changes nothing fires no event, so the guard would never be released by one -
   * this is the case VS Code avoids with `Math.max(1, target)`, at the cost of making the top of
   * the document unreachable. Handled directly instead.
   */
  it("releases the guard when the scroll was already there and no event is coming", () => {
    const h = harness();
    h.editorLine.value = 0;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(0);
    // No timer has to expire first.
    h.container.scrollTop = 60;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([10]);
    h.sync.dispose();
  });
});

describe("geometry invalidation", () => {
  it("re-reads the map after the document changes, and marks the correction programmatic", async () => {
    const h = harness();
    h.editorLine.value = 10;
    const before = h.sync.entries().length;
    const content = h.container.firstElementChild as HTMLElement;
    const extra = document.createElement("p");
    extra.className = "code-line";
    extra.setAttribute("data-line", "30");
    extra.getBoundingClientRect = () => rect(160, 20);
    content.append(extra);

    // Microtasks, not `vi.waitFor`: the observer and the coalescing tick are both microtasks, and
    // `waitFor` under fake timers advances the clock - which would expire the very guard this test
    // is about and turn the assertion below into a tautology.
    await flushMicrotasks();
    expect(h.sync.entries().length).toBe(before + 1);
    // The realignment it triggered took the guard, so the scroll it caused is not echoed back.
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
    h.sync.dispose();
  });

  it("stops observing once disposed", async () => {
    const h = harness();
    h.sync.dispose();
    h.editorLine.value = 10;
    h.emitEditorScroll();
    expect(h.container.scrollTop).toBe(0);
    h.container.scrollTop = 60;
    h.emitPreviewScroll();
    expect(h.revealed).toEqual([]);
  });
});

describe("waiting for images", () => {
  it("resolves at once when every image is already complete", async () => {
    const root = document.createElement("div");
    root.innerHTML = `<img><img>`;
    for (const image of root.querySelectorAll("img")) {
      Object.defineProperty(image, "complete", { value: true });
    }
    await expect(whenImagesSettled(root, 10_000)).resolves.toBeUndefined();
  });

  it("gives up rather than blocking on a read that never settles", async () => {
    vi.useRealTimers();
    const root = document.createElement("div");
    root.innerHTML = `<img>`;
    Object.defineProperty(root.querySelector("img")!, "complete", { value: false });
    const started = Date.now();
    await whenImagesSettled(root, 20);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("resolves when a pending image errors, not only when it loads", async () => {
    vi.useRealTimers();
    const root = document.createElement("div");
    root.innerHTML = `<img>`;
    const image = root.querySelector("img")!;
    Object.defineProperty(image, "complete", { value: false });
    const settled = whenImagesSettled(root, 10_000);
    image.dispatchEvent(new Event("error"));
    await expect(settled).resolves.toBeUndefined();
  });
});
