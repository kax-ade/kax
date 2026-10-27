import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";

/**
 * Hide or show the session column - the one path both the `toggleSidebar` chord and the chat-list
 * toggle take, so neither can drop focus the other keeps.
 *
 * Focus inside a column about to be `display: none` would fall to the body, and the next Tab would
 * start again from the top of the window. The toggle is not a fixed point to send it to any more:
 * it sits beside the machine selector while the list is shown and at the start of the leftmost
 * editor strip while it is hidden (`ChatListToggle`), so it is *inside* the column it hides. Focus
 * therefore follows it to its new place, once that has rendered - and falls back to the composer if
 * the strip has nowhere to put it.
 *
 * Showing the list again from the strip toggle does the same in reverse, so a keyboard user who
 * pressed it twice is back where they started.
 *
 * That holds for a click as much as for the chord: macOS WebKit does not focus a button on a mouse
 * click, so after a click focus is still wherever it was - possibly inside the column. Read from the
 * store at call time, so it flips whatever the column is now.
 */
export function toggleSessionSidebar(store: StoreApi<SessionState>): void {
  const s = store.getState();
  const hiding = !s.sessionSidebarHidden;
  const active = typeof document === "undefined" ? null : document.activeElement;
  const from = hiding
    ? active?.closest("[data-session-sidebar-frame]")
    : active?.closest("[data-session-sidebar-toggle='strip']");
  s.setSessionSidebarHidden(hiding);
  if (!from) return;
  afterRender(() => {
    const target = hiding
      ? document.querySelector<HTMLElement>("[data-session-sidebar-toggle='strip']")
        ?? document.querySelector<HTMLElement>(".part.editor textarea:not([disabled])")
      : document.querySelector<HTMLElement>("[data-session-sidebar-toggle='sidebar']");
    target?.focus();
  });
}

/** Two frames: one for React to commit, one for the strip slots to be lent. */
function afterRender(run: () => void): void {
  if (typeof requestAnimationFrame === "undefined") {
    setTimeout(run, 0);
    return;
  }
  requestAnimationFrame(() => requestAnimationFrame(run));
}
