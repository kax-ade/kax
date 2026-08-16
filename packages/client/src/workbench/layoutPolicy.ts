/**
 * Whether something other than the user decides how many editor groups there are.
 *
 * ## Why a module and not a lookup
 *
 * Buddy mode (`buddyLayout.ts`) allows **at most two** groups and puts every non-session editor in
 * the right one, so a feature that needs a column of its own cannot have one while it is enforcing.
 * The markdown pane's Side by side is exactly such a feature: it opens the preview beside the
 * source, the enforcement loop moves it straight back, and the reader sees a column flash into
 * existence and vanish - a control that glitches and does nothing, which is worse than a control
 * that is not offered.
 *
 * The pane could ask buddy mode directly (`activeBuddyLayout()?.enforcing()`), and that is the
 * import this module exists to avoid: `buddyLayout.workbench.ts` imports `panes.ts`, which imports
 * `markdownPane.tsx`, so reading the flag there would close a cycle through three of the largest
 * modules in the workbench. One bit, set by whoever owns the layout and read by whoever needs a
 * column, has no such shape - and states the dependency the right way round: the pane asks *"is the
 * layout mine to arrange?"*, not *"is buddy mode on?"*.
 *
 * Deliberately free of any VS Code import, for the same reason `problems.ts` is: it has to be
 * readable from a jsdom unit test.
 */

let enforced = false;
const listeners = new Set<() => void>();

/** True while a layout mode arranges the groups itself and a third column cannot survive. */
export function isEditorLayoutEnforced(): boolean {
  return enforced;
}

/**
 * Say who owns the layout. Called by `AppShell` from the effect that starts and stops buddy mode,
 * so the two can never disagree about which mode is running.
 */
export function setEditorLayoutEnforced(value: boolean): void {
  if (enforced === value) return;
  enforced = value;
  // Copied, because a listener that unsubscribes itself while being notified would otherwise
  // mutate the set mid-iteration.
  for (const listener of [...listeners]) listener();
}

/**
 * Watch for the mode switch, which can still happen mid-session.
 *
 * §4 of the buddy spec had it as a setting the user could flip at any time; the setting is
 * withdrawn, so the flip now comes from the store rather than from a control - a scenario
 * pinning a mode, or buddy mode degrading and standing down. Without this the affordances
 * gated on the flag would be right only until then, and stale in whichever direction they
 * were last painted.
 */
export function onEditorLayoutEnforcedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam: forget the flag, as a fresh page would. */
export function resetEditorLayoutPolicy(): void {
  enforced = false;
}
