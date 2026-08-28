/**
 * Which workspace page is open, as a module rather than a React context.
 *
 * # Why not a context
 *
 * The obvious home for "which page is open" is state in `AppShell` behind a provider, and it does
 * not work: `useKeybindings(keybindings)` is called at the top of `AppShell`, *above* the JSX that
 * would render the provider, so the one caller that most needs to open a page could not read it.
 * `PreviewEmpty` has the same problem from the other direction - it renders inside a workbench
 * pane, reached through a portal, and is not always mounted.
 *
 * A module-level slot serves all of them, and it is the shape this codebase already uses for
 * exactly this: `search/intent.ts` and `workbench/problems.ts`. The cost is a singleton, which is
 * correct here - there is one window and one page open in it.
 *
 * # One page, not a stack
 *
 * There is no history and no back. A page is a place the sidebar sends you, and the way back is
 * the chat list, which never left the screen. A stack would need a rule for what happens when the
 * workspace changes underneath it, for a cost nobody asked to pay.
 */

import { useSyncExternalStore } from "react";

export type WorkspacePageId = "search" | "settings" | "members";

/** A heading on the settings page a caller can ask to be scrolled to. */
export type WorkspaceSettingsAnchor = "general" | "invite" | "connection" | "machines";

export interface WorkspaceRoute {
  readonly page: WorkspacePageId;
  /** Where to land on the settings page. `undefined` means the top. */
  readonly anchor?: WorkspaceSettingsAnchor;
  /**
   * Bumped on every open request.
   *
   * The page is not remounted when it is already the one on screen, so "scroll to Invite" pressed
   * twice would be honoured once - the anchor did not change, and an effect keyed on it would not
   * re-run. The nonce is what makes the second press mean the same as the first.
   */
  readonly nonce: number;
}

let route: WorkspaceRoute | undefined;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Show a page in the editor area. Replaces whatever was open.
 *
 * A fresh object every time, never a mutated one: `useSyncExternalStore` compares snapshots by
 * identity, so an in-place edit would leave every subscriber rendering the previous page.
 */
export function openWorkspacePage(id: WorkspacePageId, anchor?: WorkspaceSettingsAnchor): void {
  nonce += 1;
  route = { page: id, ...(anchor === undefined ? {} : { anchor }), nonce };
  emit();
}

/** Put the editor area back. A no-op when nothing is open, so callers need no guard. */
export function closeWorkspacePage(): void {
  if (route === undefined) return;
  route = undefined;
  emit();
}

/** Open it, or close it if it is already the one on screen - what a nav row's second press means. */
export function toggleWorkspacePage(id: WorkspacePageId): void {
  if (route?.page === id) closeWorkspacePage();
  else openWorkspacePage(id);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = (): WorkspaceRoute | undefined => route;

/**
 * The open page and where in it, or `undefined`.
 *
 * `getServerSnapshot` is the same function as `getSnapshot`, which is right rather than lazy: the
 * value is a plain module variable that starts `undefined` in every environment, so there is no
 * server/client divergence for the third argument to reconcile.
 */
export function useWorkspaceRoute(): WorkspaceRoute | undefined {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Just which page, for the nav rows that only need to know which one to mark. */
export function useWorkspacePage(): WorkspacePageId | undefined {
  return useWorkspaceRoute()?.page;
}

/** Test hook: drop the open page so one case cannot leak into the next. */
export function resetWorkspacePage(): void {
  route = undefined;
  nonce = 0;
  emit();
}
