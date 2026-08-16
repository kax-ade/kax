/**
 * The ids the sidebar is built out of.
 *
 * Kept apart from `views.tsx` (which registers the views and therefore imports
 * React components) so that anything needing only a name pulls in only names.
 * There is no `IViewsService` wrapper here any more: the sidebar has one
 * permanent view, so nothing shows or hides one. The single would-be caller -
 * un-hiding Chats on a memento written by an older build - could not use one
 * either, because `setVisible` is refused for a `canToggleVisibility: false`
 * view; `views.tsx` repairs that in storage instead, and explains why there.
 */

/** The built-in Explorer view *container*. Not `"explorer"`. */
export const EXPLORER_VIEW_CONTAINER_ID = "workbench.view.explorer";
/** The built-in file tree *view*, which `views.tsx` deregisters and keeps deregistered. */
export const FILE_EXPLORER_VIEW_ID = "workbench.explorer.fileView";
/** VS Code's "No Folder Opened" placeholder, deregistered by the same guard. */
export const EMPTY_EXPLORER_VIEW_ID = "workbench.explorer.emptyView";
/** VS Code's "Open Editors" list, deregistered by the same guard. */
export const OPEN_EDITORS_VIEW_ID = "workbench.explorer.openEditorsView";

/** The sidebar's only view. */
export const CHAT_VIEW_ID = "cadre.chats";
