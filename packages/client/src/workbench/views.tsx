/**
 * The sidebar views: our chat list and project tree, registered as VS Code views
 * **in the same view container as the built-in file explorer**.
 *
 * ## Why one container is not a detail
 *
 * A sidebar part shows one view *container* at a time. Two views are visible
 * simultaneously, independently resizable and independently collapsible only if
 * they are registered into the **same** container. Give `cadre.chats` its own
 * container and opening it *switches away from* the file explorer - the panes
 * never appear together and "chats and files should resize against each other"
 * fails with no error at all.
 *
 * So everything goes into `workbench.view.explorer` (the built-in container id,
 * from `contrib/files/common/files.js`; `"explorer"` is not a valid id, and the
 * file *view* is a different id again, `workbench.explorer.fileView`).
 *
 * | view id | pane | owner |
 * |---|---|---|
 * | `cadre.chats` | conversation list | ours, via portal |
 * | `cadre.projects` | project / worktree / session tree | ours, via portal |
 * | `workbench.explorer.fileView` | file tree | VS Code |
 *
 * The activity bar is **not** mounted: the rail is ours because it carries
 * sign-in, daemon and connection state that no VS Code contribution models. It
 * drives `IViewsService` through `sidebarViews.ts`.
 */

import { ChatList } from "../components/ChatList.js";
import { ExplorerSection } from "../components/ExplorerSection.js";
import { useController } from "../react/context.js";
import { addPortal } from "./portals.js";
import {
  CHAT_VIEW_ID,
  EMPTY_EXPLORER_VIEW_ID,
  EXPLORER_VIEW_CONTAINER_ID,
  PROJECTS_VIEW_ID,
} from "./sidebarViews.js";

/**
 * These take no props: the pane is created by VS Code, so there is nowhere to
 * thread a callback in from. They read the controller from context instead -
 * which works precisely because the portal keeps them inside the app's React
 * tree (see `portals.tsx`).
 */
function ChatsView() {
  const controller = useController();
  return <ChatList heading={false} onOpenSession={(id) => controller.openSession(id)} />;
}

function ProjectsView() {
  const controller = useController();
  return <ExplorerSection heading={false} onOpenSession={(id) => controller.openSession(id)} />;
}

let registered: { dispose(): void } | undefined;

/**
 * Register the CADRE sidebar views. Called after `initialize()` resolves.
 *
 * The container is registered at *module load* of `explorer-service-override`, so
 * it already exists by then. If it does not, that is a real failure - the
 * explorer override fell out of the map - and throwing beats silently creating a
 * second container, which would hide the file tree behind a switcher.
 *
 * The VS Code import is dynamic for the same reason as in `services.ts`: those
 * packages ship CSS only Vite's `?inline` plugin can load.
 */
export async function registerSidebarViews(): Promise<{ dispose(): void }> {
  if (registered) return registered;

  const { registerCustomView, viewContainerRegistry, viewRegistry, ViewContainerLocation } = await import(
    "@codingame/monaco-vscode-views-service-override"
  );

  const container = viewContainerRegistry.get(EXPLORER_VIEW_CONTAINER_ID);
  if (!container) {
    throw new Error(
      `view container "${EXPLORER_VIEW_CONTAINER_ID}" is not registered - is ` +
        "explorer-service-override still in the override map?",
    );
  }

  const disposables = [
    registerCustomView({
      id: CHAT_VIEW_ID,
      name: "Chats",
      // Below zero, so chats sit above OpenEditors (0) and the file tree (1).
      order: -2,
      location: ViewContainerLocation.Sidebar,
      viewContainer: container,
      collapsed: false,
      canMoveView: true,
      // Defaults to false, and the rail's toggle is `closeView`, which does
      // nothing at all for a view that may not be hidden.
      canToggleVisibility: true,
      renderBody: (body) => addPortal(body, <ChatsView />),
    }),
    registerCustomView({
      id: PROJECTS_VIEW_ID,
      name: "Projects",
      order: -1,
      location: ViewContainerLocation.Sidebar,
      viewContainer: container,
      collapsed: false,
      canMoveView: true,
      canToggleVisibility: true,
      renderBody: (body) => addPortal(body, <ProjectsView />),
    }),
  ];

  /**
   * Drop VS Code's "No Folder Opened" view, and **keep** dropping it.
   *
   * It renders whenever the workspace has no folder - which for CADRE is simply
   * "no session is open yet" - and its only affordances are **Open Folder** and
   * **Open Recent**, wired to commands this app does not implement. A pair of
   * dead buttons is worse than an empty pane, and the pane is not empty anyway:
   * Chats and Projects are right above it.
   *
   * A one-shot deregistration is not enough, and the gap is invisible until the
   * *last* session closes. `ExplorerViewletViewsContribution` re-registers the
   * view from `onDidChangeWorkspaceFolders` whenever the folder count reaches
   * zero, so with roots now coming and going (`syncWorkspaceRoots`) the button
   * pair reappears the moment a user closes their last project - a screen nobody
   * looks at during development, because fixtures seed a session first.
   */
  let emptyView = viewRegistry.getViews(container).find((view) => view.id === EMPTY_EXPLORER_VIEW_ID);
  const dropEmptyView = () => {
    const found = viewRegistry.getViews(container).find((view) => view.id === EMPTY_EXPLORER_VIEW_ID);
    if (!found) return;
    emptyView = found;
    viewRegistry.deregisterViews([found], container);
  };
  dropEmptyView();
  const emptyViewGuard = viewRegistry.onViewsRegistered(() => dropEmptyView());

  registered = {
    dispose() {
      emptyViewGuard.dispose();
      for (const disposable of disposables) disposable.dispose();
      if (emptyView) viewRegistry.registerViews([emptyView], container);
      registered = undefined;
    },
  };
  return registered;
}
