import { useEffect } from "react";
import { useSessionState, useStoreApi } from "../react/context.js";
import { recallSession, scopeKey } from "../store/selectionMemory.js";

/**
 * Put the user back in the session this scope's project was last left on, once there is one to
 * put them in.
 *
 * `setActiveProjectKey` already restores it *synchronously* when the roster is live - the project
 * changed inside a connected context, so if the session exists it exists now. This hook is for the
 * other case, which is the one a workspace switch produces: `setActiveScope` tears the connection
 * down and redials, so at the moment the scope changes the target's roster is empty and there is
 * nothing to select. So the same restore is retried here, and the trigger is "the roster now holds
 * it" rather than a timer or a one-shot after connect - which makes a machine that comes back late
 * indistinguishable from one that was there all along. See
 * `docs/superpowers/specs/2026-08-20-scope-selection-memory-design.md` §5.
 *
 * It calls `setActiveSession`, the same action the store's synchronous path calls, deliberately:
 * one mechanism restores a selection, not two that could drift. Attaching is not this hook's job
 * and never was - `SessionPanel` attaches on mount and detaches on unmount, which is the one paired
 * source of truth that keeps the daemon's attach count from drifting up.
 *
 * Two properties, each of which is the reason a simpler version was wrong:
 *
 * - **Self-limiting.** It acts only while nothing is selected, and acting makes that false. It
 *   cannot loop, and it cannot overrule a user who has since clicked something else.
 * - **It cannot fight a deselection either**, because deselecting *deletes* the slot
 *   (`setActiveSession(undefined)`), so there is nothing left here to restore. A tombstone would
 *   have made closing a chat impossible.
 *
 * An id whose session is absent stays in the memory and is retried on the next roster, which costs
 * a map lookup.
 */
export function useRememberedSession(): void {
  const store = useStoreApi();
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const activeProjectKey = useSessionState((s) => s.activeProjectKey);
  // The scope as a string, so the effect re-runs on a workspace change without depending on the
  // `active` object's identity - which `setActiveScope` replaces even on a redundant re-assert.
  const scope = useSessionState((s) => scopeKey(s.active));
  // The roster itself: this is the arrival the whole hook waits for, and the map identity changes
  // exactly when it lands.
  const sessions = useSessionState((s) => s.sessions);

  useEffect(() => {
    if (activeSessionId !== undefined) return;
    // Read through the store rather than closing over the selected values: `sessions`,
    // `activeProjectKey` and `active` are published by separate writes, so the render this effect
    // runs after can have one of them a beat stale - and selecting the *previous* project's session
    // is precisely the bug this exists to fix.
    const state = store.getState();
    if (state.activeSessionId !== undefined) return;
    const remembered = recallSession(state.selectionMemory, state.active, state.activeProjectKey);
    if (remembered === undefined || !state.sessions.has(remembered)) return;
    state.setActiveSession(remembered);
  }, [activeSessionId, activeProjectKey, scope, sessions, store]);
}
