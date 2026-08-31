import { useCallback, useMemo, useRef, useState } from "react";

import { useOptionalSessionState, useOptionalStoreApi } from "../../react/context.js";
import type { RoundMemory } from "../../store/roundMemory.js";

/**
 * Whether one foldable thing in the transcript is open, and how to change that.
 *
 * The shape `useMachineCollapse` has, and the same reasoning for it being its own module: the
 * components could be written against this before the persistence landed, and the persistence can be
 * changed without opening them.
 */
export interface RoundExpansion {
  expanded: boolean;
  /** Flip it, and remember the flip — or forget it, when the flip restores the default. */
  toggle: () => void;
  /**
   * Drop any remembered choice, so this goes back to following its default.
   *
   * Called when a round *ends*, which is the whole of requirement 5(c)'s second half: the reader
   * expanded it to watch work happen, that work is over, and the choice should not outlive it.
   */
  reset: () => void;
}

/**
 * A default that can change under a remembered override.
 *
 * `defaultExpanded` is derived — expanded while a round runs, folded once it has finished — and the
 * store holds only *disagreements* with it (see `roundMemory.ts`). So the answer is the override when
 * there is one and the default otherwise, and "toggling back to the default" is a **delete** rather
 * than a write of the same value. Without that, a document rewritten whole on every write would
 * accumulate an entry per round anybody ever clicked.
 *
 * # Why there is a store-less path
 *
 * The transcript renders in trees with no `AppProvider`: its own unit tests, and whatever the archive
 * reader is mounted inside. `useOptionalStoreApi` returns `undefined` there and this keeps the choice
 * in component state instead — the control still works, it is just forgotten on unmount. See that
 * function for why the transcript is the case that licenses an optional accessor.
 */
export function useRoundExpansion(slot: string, defaultExpanded: boolean): RoundExpansion {
  const store = useOptionalStoreApi();
  /*
    The store-less fallback. Held even when a store exists - hooks cannot be called conditionally -
    and simply unread in that case, which costs one unused `useState` per foldable row.
  */
  const [local, setLocal] = useState<boolean | undefined>(undefined);
  /*
    Memoized on the slot rather than rebuilt per render. `useOptionalSessionState` compares snapshots
    with `Object.is` - which a boolean satisfies - but the *selector* runs on every render and on
    every store notification, and a transcript can hold a hundred of these. Bounded by mounted rows
    because it lives in the component, which a module-level cache keyed by slot would not have been:
    that grows one entry per round ever scrolled past.
  */
  const selector = useMemo(() => (state: { roundMemory: RoundMemory }) => recall(state.roundMemory, slot), [slot]);
  const remembered = useOptionalSessionState<boolean | undefined>(selector, undefined);
  const override = store === undefined ? local : remembered;
  const expanded = override ?? defaultExpanded;

  /*
    `defaultExpanded` is read through a ref by the callbacks below rather than closed over, so they
    stay stable across the running -> ended transition. Otherwise every row in a conversation would
    get new handlers the moment its round finished, which is a re-render of the whole transcript for
    a value the handler only reads when it is called.
  */
  const latestDefault = useRef(defaultExpanded);
  latestDefault.current = defaultExpanded;

  const set = useCallback(
    (choice: boolean | undefined) => {
      if (store === undefined) setLocal(choice);
      else store.getState().setRoundExpanded(slot, choice);
    },
    [store, slot],
  );

  /** A choice that agrees with the default is not a choice; `undefined` deletes the entry. */
  const asChoice = useCallback((held: boolean | undefined): boolean | undefined => {
    const target = !(held ?? latestDefault.current);
    return target === latestDefault.current ? undefined : target;
  }, []);

  /*
    **Both branches read the held value at call time, and neither closes over it.** The rule is
    `useMachineCollapse`'s: two clicks landing before a re-render must not both compute from the same
    stale value, or the second is swallowed as a no-op — fold, fold, still folded.

    The store branch reads `getState()`, which was always right. The store-less branch read the
    rendered `local` and was **not**: a double toggle before React flushed left the row where it
    started. A functional `setLocal` fixes it and takes `local` out of this callback's dependencies,
    which also restores the stability the note above `latestDefault` claims — with `local` in the deps
    every row got a new handler on every one of its own toggles. Codex caught this.
  */
  const toggle = useCallback(() => {
    if (store === undefined) {
      setLocal(asChoice);
      return;
    }
    set(asChoice(recall(store.getState().roundMemory, slot)));
  }, [store, slot, set, asChoice]);

  const reset = useCallback(() => {
    set(undefined);
  }, [set]);

  return { expanded, toggle, reset };
}

function recall(memory: RoundMemory, slot: string): boolean | undefined {
  return memory[slot];
}
