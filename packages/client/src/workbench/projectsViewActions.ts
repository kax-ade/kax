import { CHAT_VIEW_ID } from "./sidebarViews.js";
import { t } from "../i18n/index.js";

/**
 * The `+` in the PROJECTS pane's title bar: **Add project**, the sidebar's one place to add one.
 *
 * # Why this module exists at all
 *
 * "The PROJECTS row" is two different things depending on who drew it. In the scenario frame and in
 * browser mode `ChatList` renders its own `<h2>` and the button is an ordinary React child of it. In
 * the real workbench `ChatList` is passed `heading={false}` because the view pane draws its own title
 * -- so there is no element of ours to hang a button on, and the only way to put one there is to
 * contribute a view-title action the way an extension would. (The same mechanism carried the
 * machine-inferring new-chat `+` for one release, #476, until #525 deleted it.)
 *
 * # The registry, and why it is not a store import
 *
 * A VS Code command runs outside React, and the dialog it opens is React state in `ChatList`. Rather
 * than hand the workbench a store singleton, the React side registers what it can do and this module
 * calls it -- the direction of dependency `portals.tsx` uses, and for the same reason: this file must
 * stay reachable from jsdom tests without dragging in the service graph.
 *
 * The two sides can arrive in either order. React mounts when the portal renders, which is after
 * `registerCustomView`; but {@link registerProjectsViewActions} awaits dynamic imports first, so a
 * fast mount can land before the context keys exist. Hence the held action and the reapply on
 * registration.
 */

/** The command id. Namespaced like every other id we contribute, so it cannot collide with VS Code's. */
export const PROJECTS_ADD_PROJECT_COMMAND = "cadre.projects.addProject";

/**
 * Whether the `+` is shown at all: false where there is nothing to add a project to (a relay
 * workspace this user may only read), where a greyed button would be a promise nobody can keep.
 */
export const PROJECTS_ADD_OFFERED_KEY = "cadreProjectsAddProjectOffered";
/** Whether it can be pressed right now: false while a relay workspace's tree is still loading. */
export const PROJECTS_ADD_ENABLED_KEY = "cadreProjectsAddProjectEnabled";

export interface AddProjectAction {
  run: () => void;
  offered: boolean;
  enabled: boolean;
}

type Key = { set(value: boolean): void; reset(): void };

let action: AddProjectAction | undefined;
let keys: { offered: Key; enabled: Key } | undefined;
/**
 * Who published {@link action}, so a departing publisher cannot withdraw somebody else's.
 *
 * React does not promise that an outgoing tree's cleanup runs before an incoming one's effect (it
 * demonstrably does not under StrictMode's mount/unmount/mount), so an unconditional clear on
 * unmount could blank the button for the rest of the session. An opaque token, compared by identity.
 */
let owner: object | undefined;

function apply(): void {
  keys?.offered.set(action?.offered === true);
  keys?.enabled.set(action?.offered === true && action.enabled);
}

/** Publish what the `+` does, from React, and get back the way to withdraw it. */
export function setAddProjectAction(next: AddProjectAction): () => void {
  const token = {};
  owner = token;
  action = next;
  apply();
  return () => {
    if (owner !== token) return;
    owner = undefined;
    action = undefined;
    apply();
  };
}

/**
 * Run the `+`, if it can run.
 *
 * Guarded rather than trusting the menu item's `precondition`: the command is reachable from the
 * palette and from any keybinding a user binds to it, and neither consults a `when` clause.
 */
export function runAddProjectAction(): void {
  if (action?.offered === true && action.enabled) action.run();
}

/**
 * Register the command, its context keys and its place in the pane title bar.
 *
 * Returns a disposable for `views.tsx`'s own `disposables` list, so one lifetime covers the view and
 * its button.
 */
export async function registerProjectsViewActions(): Promise<{ dispose(): void }> {
  const [{ MenuRegistry, MenuId }, { CommandsRegistry }, { ContextKeyExpr }, { getService, IContextKeyService }] =
    await Promise.all([
      import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
      import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
      import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
      import("@codingame/monaco-vscode-api"),
    ]);

  const contextKeyService = (await getService(IContextKeyService)) as unknown as {
    createKey(key: string, value: boolean): Key;
  };
  keys = {
    offered: contextKeyService.createKey(PROJECTS_ADD_OFFERED_KEY, false),
    enabled: contextKeyService.createKey(PROJECTS_ADD_ENABLED_KEY, false),
  };
  // Seeded from whatever React has already published - see the header on the ordering.
  apply();

  const disposables = [
    CommandsRegistry.registerCommand(PROJECTS_ADD_PROJECT_COMMAND, () => runAddProjectAction()),
    MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
      group: "navigation",
      order: 1,
      command: {
        id: PROJECTS_ADD_PROJECT_COMMAND,
        // The toolbar button's tooltip and accessible name. Read once, at registration, like the
        // pane's own title in `views.tsx`.
        title: t("session.chatList.addProject"),
        icon: { id: "add" },
        // `precondition` greys the button while a relay tree loads; `when` removes it where no
        // project can be added at all.
        precondition: ContextKeyExpr.has(PROJECTS_ADD_ENABLED_KEY),
      },
      // Scoped to our pane. `MenuId.ViewTitle` is shared by every view in the workbench, so without
      // the view clause the `+` would appear over the Search and Source Control panes as well.
      when: ContextKeyExpr.and(ContextKeyExpr.equals("view", CHAT_VIEW_ID), ContextKeyExpr.has(PROJECTS_ADD_OFFERED_KEY)),
    }),
  ];

  return {
    dispose() {
      for (const disposable of disposables) disposable.dispose();
      keys?.offered.reset();
      keys?.enabled.reset();
      keys = undefined;
    },
  };
}
