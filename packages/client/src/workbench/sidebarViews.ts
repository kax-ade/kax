/**
 * The React shell's side of `IViewsService`.
 *
 * Kept apart from `views.tsx` (which registers the views and therefore imports
 * React components) so that a plain component with jsdom unit tests pulls in
 * nothing but this file. Every VS Code import below is dynamic *and* gated on
 * {@link isWorkbenchStarted}, so a component rendered in jsdom never reaches the
 * service graph at all.
 */

import { isWorkbenchStarted } from "./host.js";
import type { SidebarSectionId } from "../store/store.js";

/** The built-in Explorer view *container*. Not `"explorer"`. */
export const EXPLORER_VIEW_CONTAINER_ID = "workbench.view.explorer";
/** The built-in file tree *view*, inside that container. */
export const FILE_EXPLORER_VIEW_ID = "workbench.explorer.fileView";
/** VS Code's "No Folder Opened" placeholder, which `views.tsx` deregisters. */
export const EMPTY_EXPLORER_VIEW_ID = "workbench.explorer.emptyView";

export const CHAT_VIEW_ID = "cadre.chats";

export interface ToggleableView {
  /**
   * The persisted settings key. Deliberately unchanged from the pre-cutover
   * section ids (`cadre.settings` -> `sidebarSections`): renaming one would
   * silently reset the visibility preference of anyone who had toggled it.
   */
  id: SidebarSectionId;
  viewId: string;
  label: string;
}

/**
 * The views whose visibility is persisted, in sidebar order.
 *
 * Nothing in the app *drives* a toggle any more - the rail went back to being a
 * workspace switcher and VS Code's own view menu is the show/hide route - so this
 * list is now read in one direction: `AppShell` mirrors what the menu did into
 * the stored preference.
 *
 * One entry, since the Projects pane was retired: the file tree is VS Code's own
 * view, registered with `canToggleVisibility: false` by
 * `ExplorerViewletViewsContribution`, so its visibility is not ours to record.
 * `SidebarSectionId` still carries `"explorer"` because it is a persisted key (`cadre.settings` -> `sidebarSections`) that existing installs
 * have written; dropping it from the type would not delete the stored value, it
 * would only stop anything reading it.
 */
export const TOGGLEABLE_VIEWS: readonly ToggleableView[] = [
  { id: "chat", viewId: CHAT_VIEW_ID, label: "Chats" },
];

interface ViewsServiceLike {
  isViewVisible(id: string): boolean;
  openView(id: string, focus?: boolean): Promise<unknown>;
  closeView(id: string): void;
  onDidChangeViewVisibility(listener: (e: { id: string; visible: boolean }) => void): { dispose(): void };
}

async function viewsService(): Promise<ViewsServiceLike | undefined> {
  if (!isWorkbenchStarted()) return undefined;
  const { getService, IViewsService } = await import("@codingame/monaco-vscode-api");
  return (await getService(IViewsService)) as unknown as ViewsServiceLike;
}

/**
 * Show or hide one sidebar view.
 *
 * The file explorer view is registered with `canToggleVisibility: false`, so this
 * is only meaningful for our own - which is registered with it `true` precisely
 * so `closeView` is not a no-op.
 */
export async function setViewVisible(viewId: string, visible: boolean): Promise<void> {
  const service = await viewsService();
  if (!service) return;
  if (visible) await service.openView(viewId, false);
  else service.closeView(viewId);
}

export async function isViewVisible(viewId: string): Promise<boolean> {
  return (await viewsService())?.isViewVisible(viewId) ?? false;
}

/**
 * Subscribe to visibility changes so a pane hidden or restored from VS Code's own
 * view menu is persisted. Safe to call before the service exists: the listener is
 * simply never attached.
 */
export function onViewVisibilityChange(
  listener: (event: { id: string; visible: boolean }) => void,
): () => void {
  let attached: { dispose(): void } | undefined;
  let cancelled = false;
  void viewsService().then((service) => {
    if (cancelled || !service) return;
    attached = service.onDidChangeViewVisibility(listener);
  });
  return () => {
    cancelled = true;
    attached?.dispose();
  };
}
