import { describe, expect, it } from "vitest";
import { onForeground } from "./foreground.js";

function fakeDocument(initial: DocumentVisibilityState = "visible") {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: initial,
    addEventListener: (_type: string, listener: () => void) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: () => void) => { listeners.delete(listener); },
  };
  const set = (state: DocumentVisibilityState) => {
    doc.visibilityState = state;
    for (const listener of [...listeners]) listener();
  };
  return { doc: doc as unknown as Document, set, listeners };
}

describe("onForeground", () => {
  it("fires on return from a background long enough for the OS to have killed the socket", () => {
    const { doc, set } = fakeDocument();
    let clock = 0;
    let resumes = 0;
    onForeground(() => { resumes += 1; }, { minHiddenMs: 5_000, doc, now: () => clock });

    set("hidden");
    clock = 60_000;
    set("visible");

    expect(resumes).toBe(1);
  });

  it("ignores a glance away that is shorter than the threshold", () => {
    const { doc, set } = fakeDocument();
    let clock = 0;
    let resumes = 0;
    onForeground(() => { resumes += 1; }, { minHiddenMs: 5_000, doc, now: () => clock });

    set("hidden");
    clock = 1_000;
    set("visible");

    expect(resumes).toBe(0);
  });

  it("counts from the first hide, and from a page that started hidden", () => {
    const { doc, set } = fakeDocument("hidden");
    let clock = 0;
    let resumes = 0;
    onForeground(() => { resumes += 1; }, { minHiddenMs: 5_000, doc, now: () => clock });

    clock = 4_000;
    set("hidden"); // a repeat must not restart the clock
    clock = 6_000;
    set("visible");

    expect(resumes).toBe(1);
  });

  it("stops listening when unsubscribed", () => {
    const { doc, set, listeners } = fakeDocument();
    let clock = 0;
    let resumes = 0;
    const off = onForeground(() => { resumes += 1; }, { minHiddenMs: 0, doc, now: () => clock });
    off();

    set("hidden");
    clock = 10_000;
    set("visible");

    expect(resumes).toBe(0);
    expect(listeners.size).toBe(0);
  });
});
