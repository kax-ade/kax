import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";

/**
 * Hide or show the session column - the one path both the `toggleSidebar` chord and the rail's
 * button take, so neither can drop focus the other keeps.
 *
 * Focus inside a column about to be `display: none` would fall to the body, and the next Tab would
 * start again from the top of the window. The rail's toggle is the one control beside it that stays,
 * and the one that brings the column back, so focus goes there first.
 *
 * That holds for a click on the rail button as much as for the chord: macOS WebKit does not focus a
 * button on a mouse click, so after a click focus is still wherever it was - possibly inside the
 * column. Read from the store at call time, so it flips whatever the column is now.
 */
export function toggleSessionSidebar(store: StoreApi<SessionState>): void {
  const s = store.getState();
  if (!s.sessionSidebarHidden && document.activeElement?.closest("[data-session-sidebar-frame]")) {
    document.querySelector<HTMLElement>("[data-session-sidebar-toggle]")?.focus();
  }
  s.setSessionSidebarHidden(!s.sessionSidebarHidden);
}
