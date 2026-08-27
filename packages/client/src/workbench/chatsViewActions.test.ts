import { afterEach, describe, expect, it, vi } from "vitest";
import { isNewChatEnabled, runNewChatAction, setNewChatAction } from "./chatsViewActions.js";

/**
 * The slot the CHATS pane's `+` reads its behaviour out of.
 *
 * One module-level slot with many possible publishers is a lost-update hazard, and the case worth a
 * test is the one that is invisible when it goes wrong: a chats list unmounting *after* its
 * replacement has published would, with an unconditional cleanup, blank the toolbar button for the
 * rest of the session. Nothing on screen would say why, and no other suite would notice -- the
 * registration lives in an effect and the button lives in VS Code.
 *
 * React does not order an outgoing tree's cleanup against an incoming one's effect across roots, and
 * StrictMode's mount/unmount/mount makes the interleaving routine rather than exotic. Raised in
 * review, 2026-08-28.
 *
 * Only the registry is exercised. The VS Code half needs `MenuRegistry` and a live workbench, which
 * `e2e/app-boot.spec.ts` reaches and jsdom must not.
 */

const released: (() => void)[] = [];

function publish(over: { enabled?: boolean } = {}) {
  const run = vi.fn();
  const release = setNewChatAction({ enabled: over.enabled ?? true, run });
  released.push(release);
  return { run, release };
}

// The module holds its slot across a file, so a case that left one published would leak into the
// next. Released newest-first, so each release is the owner when it fires.
afterEach(() => {
  for (const release of released.splice(0).reverse()) release();
});

describe("setNewChatAction", () => {
  it("publishes what the command should run", () => {
    const { run } = publish();
    expect(isNewChatEnabled()).toBe(true);

    runNewChatAction();

    expect(run).toHaveBeenCalledTimes(1);
  });

  /*
    The command is reachable from the palette and from any keybinding, neither of which consults the
    menu item's `precondition` - so a disabled `+` has to be inert here too, not merely grey.
  */
  it("runs nothing while there is no machine to aim at", () => {
    const { run } = publish({ enabled: false });
    expect(isNewChatEnabled()).toBe(false);

    runNewChatAction();

    expect(run).not.toHaveBeenCalled();
  });

  it("runs nothing once the publisher has released", () => {
    const { run, release } = publish();
    release();

    runNewChatAction();

    expect(run).not.toHaveBeenCalled();
    expect(isNewChatEnabled()).toBe(false);
  });

  /*
    The defect this file exists for. The first publisher's cleanup fires *after* the second has taken
    the slot -- unmount-after-mount -- and must do nothing at all. Before the ownership token, this
    left `isNewChatEnabled()` false and the second registration unreachable.
  */
  it("ignores a stale release once somebody else has published", () => {
    const first = publish();
    const second = publish();

    first.release();

    expect(isNewChatEnabled()).toBe(true);
    runNewChatAction();
    expect(second.run).toHaveBeenCalledTimes(1);
    expect(first.run).not.toHaveBeenCalled();
  });

  it("still lets the current publisher release after a stale one tried", () => {
    const first = publish();
    const second = publish();
    first.release();

    second.release();

    expect(isNewChatEnabled()).toBe(false);
  });

  // StrictMode invokes a cleanup twice; the second must not clear a registration made in between.
  it("is idempotent", () => {
    const { release } = publish();
    release();
    const next = publish();

    release();

    expect(isNewChatEnabled()).toBe(true);
    runNewChatAction();
    expect(next.run).toHaveBeenCalledTimes(1);
  });
});
