import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { roundSlot } from "../../store/roundMemory.js";
import { useRoundExpansion, type RoundExpansion } from "./useRoundExpansion.js";

/**
 * The hook on its own, for the one property no component test can reach: **two toggles inside a
 * single commit**.
 *
 * `fireEvent.click` twice is two events and React flushes between them, so a component test cannot
 * pose the case. Calling `toggle()` twice inside one `act()` can, and that is exactly the shape the
 * rule exists for: a handler that computed its target from a *rendered* value would have both calls
 * read the same stale state and request the same target, leaving the row where it started.
 *
 * Both paths are covered, because they are different code: with a store the held value comes from
 * `getState()`, and without one from a functional `setState`.
 */

/**
 * A fresh slot per harness, because `createSessionStore` **reloads the persisted document**.
 *
 * Without this the cases pollute each other through `localStorage`: the three-toggle case leaves an
 * override stored, the next case builds a "new" store that loads it, and its first toggle then folds
 * where it should open. That failure looks exactly like a broken toggle, which is the wrong thing for
 * a suite to say.
 */
let slots = 0;
function nextSlot(): string {
  slots += 1;
  return roundSlot("s-1", `u${slots}`);
}

function harness(withStore: boolean) {
  const SLOT = nextSlot();
  const store = createSessionStore();
  let api: RoundExpansion | undefined;
  function Probe({ defaultExpanded }: { defaultExpanded: boolean }) {
    api = useRoundExpansion(SLOT, defaultExpanded);
    return null;
  }
  const tree = (defaultExpanded: boolean) =>
    withStore ? (
      <AppProvider value={{ store, controller: {} as Controller }}>
        <Probe defaultExpanded={defaultExpanded} />
      </AppProvider>
    ) : (
      <Probe defaultExpanded={defaultExpanded} />
    );
  const view = render(tree(false));
  return {
    store,
    slot: SLOT,
    get current(): RoundExpansion {
      if (api === undefined) throw new Error("hook did not run");
      return api;
    },
    setDefault: (next: boolean) => act(() => { view.rerender(tree(next)); }),
  };
}

describe.each([
  ["with a store", true],
  ["without a store", false],
])("useRoundExpansion %s", (_label, withStore) => {
  it("follows the default until the reader disagrees", () => {
    const h = harness(withStore);
    expect(h.current.expanded).toBe(false);
    h.setDefault(true);
    expect(h.current.expanded).toBe(true);
  });

  it("toggles away from the default and back", () => {
    const h = harness(withStore);
    act(() => h.current.toggle());
    expect(h.current.expanded).toBe(true);
    act(() => h.current.toggle());
    expect(h.current.expanded).toBe(false);
  });

  it("honours two toggles inside one commit rather than swallowing the second", () => {
    // The stale-closure case. Both calls land before React re-renders, so a handler reading a
    // rendered value would compute the same target twice and finish *open* instead of back where it
    // started.
    const h = harness(withStore);
    act(() => {
      h.current.toggle();
      h.current.toggle();
    });
    expect(h.current.expanded).toBe(false);
  });

  it("ends up open after three toggles, so the count is honoured and not just the parity of one", () => {
    const h = harness(withStore);
    act(() => {
      h.current.toggle();
      h.current.toggle();
      h.current.toggle();
    });
    expect(h.current.expanded).toBe(true);
  });

  it("reset returns it to the default whatever the reader chose", () => {
    const h = harness(withStore);
    act(() => h.current.toggle());
    expect(h.current.expanded).toBe(true);
    act(() => h.current.reset());
    expect(h.current.expanded).toBe(false);
  });
});

describe("useRoundExpansion and the store", () => {
  it("stores the disagreement and deletes it when the reader agrees back", () => {
    const h = harness(true);
    act(() => h.current.toggle());
    expect(h.store.getState().roundMemory[h.slot]).toBe(true);
    act(() => h.current.toggle());
    // Deleted, not stored as `false`: that is what keeps the settings document from accumulating an
    // entry per round anybody ever clicked.
    expect(h.store.getState().roundMemory[h.slot]).toBeUndefined();
  });

  it("writes nothing at all without a store, and still answers", () => {
    const h = harness(false);
    act(() => h.current.toggle());
    expect(h.current.expanded).toBe(true);
    expect(h.store.getState().roundMemory[h.slot]).toBeUndefined();
  });
});

describe("useRoundExpansion without a store", () => {
  it("still works, because the transcript must render outside the app shell", () => {
    // `ReadOnlyTranscript` is what the archive reader mounts, and the transcript's own unit tests
    // mount it with no provider at all. Remembering the fold is a nicety; drawing is not.
    const h = harness(false);
    act(() => h.current.toggle());
    expect(h.current.expanded).toBe(true);
  });
});
