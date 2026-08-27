/**
 * The one-slot mailbox between "something asked for a search" and the panel that runs it.
 *
 * # Why a mailbox and not a prop
 *
 * The panel is mounted by the workbench, not by a React parent, so nobody who wants to *start* a
 * search has a way to hand it one. Worse, the two things that ask - the keybinding and the
 * "Search this session" action - can each arrive in either order relative to the panel:
 *
 * - **Before it exists.** Opening the pane is async (the editor input is registered lazily), so the
 *   first `Ctrl+Shift+F` publishes an intent for a component that has not mounted yet. A panel that
 *   only subscribed would miss it and come up blank.
 * - **After it exists.** A second press, or a scoped search from another session, arrives while the
 *   panel is already mounted. The input's `matches()` is a type check, so reopening does *not*
 *   remount it, and a panel that only read on mount would ignore the new query.
 *
 * So both: {@link takeSearchIntent} on mount, {@link onSearchIntent} for the rest. One slot rather
 * than a queue, because two searches in flight is not a thing a person means - the second replaces
 * the first, exactly as retyping does.
 */

export interface SearchIntent {
  /** The query text to put in the box. Empty means "leave what is there". */
  readonly query: string;
  /**
   * Run it immediately rather than waiting for the user to press Enter.
   *
   * False for a bare keybinding: the user asked for the search box, and firing a fan-out across
   * every machine because a leftover query happened to be in it is work nobody asked for.
   */
  readonly run: boolean;
}

let slot: SearchIntent | undefined;
const listeners = new Set<(intent: SearchIntent) => void>();

/** Ask for a search. Replaces any intent not yet collected. */
export function requestSearch(intent: SearchIntent): void {
  slot = intent;
  for (const listener of [...listeners]) listener(intent);
}

/** Collect and clear the pending intent. Returns `undefined` when there is none. */
export function takeSearchIntent(): SearchIntent | undefined {
  const intent = slot;
  slot = undefined;
  return intent;
}

/** Hear about intents published from now on. */
export function onSearchIntent(listener: (intent: SearchIntent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: drop a pending intent so one case cannot leak into the next. */
export function resetSearchIntent(): void {
  slot = undefined;
}
