/**
 * The wiring between the `plugin.data.*` family and the controller — the one place the two are
 * joined, and the one place a byte budget can be silently lost.
 *
 * **Why this file exists at all.** A reader wired as `(sessionId, target) =>
 * controller.readVcsDiff(sessionId, target)` satisfies its type perfectly: TypeScript allows a
 * function to declare fewer parameters than the type it implements, so dropping the third argument
 * is not an error and nothing else in the suite can see it. The handler on the other side
 * (`plugins/pluginDataBridge.ts`) computes and clamps a budget, and the controller forwards one —
 * but only if something actually passes it through here. Written inline in `main()`, that arrow was
 * unreachable from a test, and an independent review found the budget being discarded exactly that
 * way: every plugin diff read stayed on the daemon's 512 KiB default, which the frame bridge
 * refuses above 64 KiB, so the fix two layers down had no effect end to end.
 *
 * So this asserts the *join* rather than either half: that each reader forwards every argument it
 * is given. The halves have their own tests; a gap between them is only visible here.
 */

import { describe, expect, it, vi } from "vitest";
import { pluginDataReaders } from "./main.js";

/** A controller whose four plugin-facing readers record what they were called with. */
function fakeController() {
  return {
    readVcsSummary: vi.fn(async () => ({})),
    readVcsDiff: vi.fn(async () => ({})),
    readVcsRemote: vi.fn(async () => ({})),
    readSessionHistory: vi.fn(async () => ({})),
  };
}

describe("pluginDataReaders", () => {
  it("forwards a diff's byte budget rather than dropping it", () => {
    // **The defect this file was written for.** The budget is the whole reason `vcs.diff` grew a
    // `maxBytes` field (#1083): a plugin's reply crosses the frame bridge, which refuses a result
    // over 64 KiB outright, where the desktop client's transport carries the daemon's own 512 KiB.
    // An arrow that forgets the third argument compiles and silently restores the bug.
    const controller = fakeController();
    const readers = pluginDataReaders(controller as never);

    void readers.readVcsDiff("s-1", "commit:deadbee", 16 * 1024);
    expect(controller.readVcsDiff).toHaveBeenCalledWith("s-1", "commit:deadbee", 16 * 1024);
  });

  it("forwards a history page's cursor and budget", () => {
    // The same shape, and the same trap: `readSessionHistory` takes a cursor *and* a budget, and
    // dropping either leaves the caller with a differently-sized answer than it asked for.
    const controller = fakeController();
    const readers = pluginDataReaders(controller as never);

    void readers.readSessionHistory("s-1", "cursor-abc", 8 * 1024);
    expect(controller.readSessionHistory).toHaveBeenCalledWith("s-1", "cursor-abc", 8 * 1024);

    // An absent cursor is a real value on this path — the first page — so it must be passed through
    // as `undefined` rather than dropped, which a shorter arrow would also do by accident.
    void readers.readSessionHistory("s-1", undefined, 8 * 1024);
    expect(controller.readSessionHistory).toHaveBeenCalledWith("s-1", undefined, 8 * 1024);
  });

  it("passes the session id to the readers that take only one", () => {
    // Cheap, and here so a reader added later with a dropped argument fails something: the shape of
    // this file is "every argument reaches the controller", not "the two interesting ones do".
    const controller = fakeController();
    const readers = pluginDataReaders(controller as never);

    void readers.readVcsSummary("s-1");
    void readers.readVcsRemote("s-1");
    expect(controller.readVcsSummary).toHaveBeenCalledWith("s-1");
    expect(controller.readVcsRemote).toHaveBeenCalledWith("s-1");
  });
});

/**
 * The same join for the `open` family, and the same class of defect.
 *
 * This one is a *pair* of calls rather than a single forward, and the order is the property that
 * matters: the Review tab is one per session, so a target set after the tab opens shows the
 * previous diff for a frame. `components/git/GitSections.tsx` carries the same order with the same
 * comment; this is the plugin-facing copy of it, and a copy is exactly where a step gets dropped.
 */
describe("pluginOpeners", () => {
  it("sets the target before it opens the tab, and passes the session through", async () => {
    const { pluginOpeners } = await import("./main.js");
    const order: string[] = [];
    const setReviewTarget = vi.fn(() => { order.push("target"); });
    const openReviewEditor = vi.fn(async () => { order.push("open"); });

    const openers = pluginOpeners({ setReviewTarget, openReviewEditor } as never);
    await openers.openReviewDiff("s-1", "commit:deadbee");

    expect(setReviewTarget).toHaveBeenCalledWith("s-1", { scope: { kind: "diff", target: "commit:deadbee" } });
    expect(openReviewEditor).toHaveBeenCalledWith("s-1");
    // The order, not just that both happened: "open then target" is the defect.
    expect(order).toEqual(["target", "open"]);
  });

  it("propagates a thrown failure rather than reporting it as a click that worked", async () => {
    // `components/openReview.ts`'s `openReview` does the same two calls and *swallows* the failure
    // into the workbench's problem store. That is right for a host-rendered row and wrong here: a
    // plugin's call has to fail visibly, or the frame reports a click that opened nothing.
    //
    // What this pins is the **propagation**, not "the tab always opens" — see `pluginOpeners`' own
    // comment for the one failure `openReviewEditor` cannot report at all.
    const { pluginOpeners } = await import("./main.js");
    const openers = pluginOpeners({
      setReviewTarget: () => {},
      openReviewEditor: async () => { throw new Error("no such pane"); },
    } as never);
    await expect(openers.openReviewDiff("s-1", "commit:deadbee")).rejects.toThrow("no such pane");
  });
});
