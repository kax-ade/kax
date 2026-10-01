/**
 * The Summary card's remembered state: which sections are folded, and how far each session's
 * Subagents list is unfolded (#1077).
 *
 * The shape `useRoundExpansion` has, and the same reasoning for it being its own module: the card
 * could be written against this before the persistence landed, and the persistence can be changed
 * without opening it.
 *
 * # Why there is a store-less path
 *
 * `SummaryCard.test.tsx` mounts the card bare, and the archive reader mounts the same transcript
 * with no `AppProvider` at all. `useOptionalStoreApi` returns `undefined` there and these hooks
 * keep the choice in component state instead - the control still works, it is simply forgotten on
 * unmount. See that function for why the transcript is the case that licenses an optional accessor.
 */

import { useCallback, useMemo, useState } from "react";

import { useOptionalSessionState, useOptionalStoreApi } from "../../react/context.js";
import type {
  SummaryCardSections,
  SummarySubagentsPrefs,
  SummarySubagentsView,
} from "./summaryModel.js";

/** One section's fold, and how to change it. */
export interface SectionFold {
  readonly folded: boolean;
  toggle(): void;
}

/**
 * Whether one section of the card is folded away, and how to fold it.
 *
 * **Global**, one entry per section id and no session in the key: the card reads the same value in
 * every chat, which is what `SessionState.summaryCardSections` records the argument for. `false` is
 * the absence of an entry rather than a stored value, so the document holds only folded sections.
 *
 * Takes the id at **call time** rather than closing over it, because the card draws a built-in
 * section and a plugin's contributed one from the same list and a plugin's id is only known to the
 * roster that produced it. The state itself is keyed by that id, so the two kinds share one fold.
 */
export function useSectionFold(id: string): SectionFold {
  const store = useOptionalStoreApi();
  /*
    The store-less fallback. Held even when a store exists - hooks cannot be called conditionally -
    and simply unread in that case, which costs one unused `useState` per section.
  */
  const [local, setLocal] = useState<{ id: string; folded: boolean } | undefined>(undefined);
  /*
    Memoized on the id rather than rebuilt per render, as `useRoundExpansion` does and for its
    reason: the selector runs on every render and on every store notification, and the card is
    mounted in every chat panel.
  */
  const selector = useMemo(
    () => (state: { summaryCardSections: SummaryCardSections }) => state.summaryCardSections[id] === true,
    [id],
  );
  const remembered = useOptionalSessionState(selector, false);
  /*
    **Keyed by the id the value was stored for**, so a component reused for a different section
    cannot inherit the last one's fold. Reached only with no store - the store path is keyed by the
    selector above - but a leak there would fold a section nobody touched. An outside review caught
    this.
  */
  const folded = local !== undefined && local.id === id ? local.folded : remembered;

  const toggle = useCallback(() => {
    if (store === undefined) {
      setLocal((held) => ({ id, folded: !(held !== undefined && held.id === id && held.folded) }));
      return;
    }
    /*
      Read at call time rather than closed over, which is `useRoundExpansion`'s rule and the reason
      for it: two clicks landing before a re-render must not both compute from the same stale value,
      or the second is swallowed as a no-op - fold, fold, and the section is still expanded.
    */
    const held = store.getState().summaryCardSections[id] === true;
    store.getState().setSummarySectionFolded(id, !held);
  }, [store, id]);

  return { folded, toggle };
}

/**
 * The whole card's folds as one value, for the **plugin** sections.
 *
 * A plugin section is not drawn by {@link Section} - it is a sandboxed frame in host-drawn chrome
 * (`PluginSectionFrame.tsx`), so it cannot call a hook of its own and asks the card for its state.
 * That state used to be a `useState<ReadonlySet<string>>` in the card, which survived a remount but
 * not the card closing; it is now the same `summaryCardSections` map the built-in sections read, so
 * the two kinds cannot come to disagree about what "folded" means (#1077).
 */
export function useSectionFolds(): {
  readonly folded: ReadonlySet<string>;
  toggle(id: string): void;
} {
  const store = useOptionalStoreApi();
  const [local, setLocal] = useState<ReadonlySet<string>>(() => new Set());
  /*
    **A string, because the snapshot is compared with `Object.is`.** `useOptionalSessionState`
    documents the constraint: a selector returning an array builds a new reference on every store
    notification, which `useSyncExternalStore` reads as a change and re-renders for ever. The ids
    joined by NUL - a character that cannot appear in either a built-in id or `plugin:contribution`
    - is injective and stable, and insertion order makes two different maps incapable of colliding.
  */
  const selector = useMemo(
    () => (state: { summaryCardSections: SummaryCardSections }) => Object.keys(state.summaryCardSections).join("\u0000"),
    [],
  );
  const keys = useOptionalSessionState<string>(selector, "");
  const folded = useMemo(() => new Set(keys === "" ? [] : keys.split("\u0000")), [keys]);

  const toggle = useCallback(
    (id: string) => {
      if (store === undefined) {
        setLocal((current) => {
          const next = new Set(current);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        });
        return;
      }
      const held = store.getState().summaryCardSections[id] === true;
      store.getState().setSummarySectionFolded(id, !held);
    },
    [store],
  );

  /*
    **The local set when there is no store**, or a plugin section could never fold there: the store
    snapshot stays empty, so toggling updated `local` and the returned set ignored it - while a
    built-in `Section` beside it, on `useSectionFold`'s own fallback, folded fine. Two kinds of
    section disagreeing about one click is the defect this file exists to prevent. An outside review
    caught it.
  */
  return { folded: store === undefined ? local : folded, toggle };
}

/**
 * How far one session's Subagents section is unfolded, and how to move it.
 *
 * **Per session**, keyed on the id the panel is showing: see `SessionState.summarySubagents` for why
 * this one is not global when the fold above is.
 */
export function useSubagentsView(sessionId: string): {
  readonly view: SummarySubagentsView;
  setView(view: SummarySubagentsView): void;
} {
  const store = useOptionalStoreApi();
  const [local, setLocal] = useState<{ sessionId: string; view: SummarySubagentsView } | undefined>(undefined);
  const selector = useMemo(
    () => (state: { summarySubagents: SummarySubagentsPrefs }) => state.summarySubagents[sessionId] ?? "default",
    [sessionId],
  );
  // A string, so `Object.is` settles it - the constraint `useOptionalSessionState` documents.
  const remembered = useOptionalSessionState<SummarySubagentsView>(selector, "default");
  // Keyed, for `useSectionFold`'s reason: a panel reused for another session must not inherit the
  // last one's state. An outside review caught this.
  const view = store === undefined ? (local !== undefined && local.sessionId === sessionId ? local.view : "default") : remembered;

  const setView = useCallback(
    (next: SummarySubagentsView) => {
      if (store === undefined) setLocal({ sessionId, view: next });
      else store.getState().setSummarySubagentsView(sessionId, next);
    },
    [store, sessionId],
  );

  return { view, setView };
}
