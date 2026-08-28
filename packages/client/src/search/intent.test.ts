/**
 * The mailbox's one rule that is not obvious from its shape: a delivered intent is *gone*.
 *
 * The slot exists for the ordering where an intent is published before the panel mounts, and it is
 * the only ordering it exists for. Leaving a copy behind after a listener has been handed one turns
 * `takeSearchIntent` from a mount-time collection into a second delivery that any later re-run of
 * the panel's effect will trigger - see `SearchPanel.test.tsx` for what that does to somebody who
 * was mid-sentence.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  onSearchIntent,
  requestSearch,
  resetSearchIntent,
  takeSearchIntent,
  type SearchIntent,
} from "./intent.js";

afterEach(() => resetSearchIntent());

describe("search intent mailbox", () => {
  it("parks an intent published before anything is listening", () => {
    requestSearch({ query: "deploy", run: true });

    expect(takeSearchIntent()).toEqual({ query: "deploy", run: true });
    // And only once: the second caller is a re-run, not a second panel.
    expect(takeSearchIntent()).toBeUndefined();
  });

  it("keeps nothing back once a listener has been handed the intent", () => {
    const seen: SearchIntent[] = [];
    const off = onSearchIntent((intent) => seen.push(intent));
    try {
      requestSearch({ query: "deploy", run: false });

      expect(seen).toEqual([{ query: "deploy", run: false }]);
      // The delivery happened. A copy in the slot would be collected again by the next effect run.
      expect(takeSearchIntent()).toBeUndefined();
    } finally {
      off();
    }
  });

  it("drops an intent nobody collected when a later one is delivered", () => {
    requestSearch({ query: "first", run: false });
    const off = onSearchIntent(() => {});
    try {
      requestSearch({ query: "second", run: false });

      // `second` went to the listener; `first` must not outlive it in the slot, or a panel
      // mounting afterwards would come up with a query two requests out of date.
      expect(takeSearchIntent()).toBeUndefined();
    } finally {
      off();
    }
  });
});
