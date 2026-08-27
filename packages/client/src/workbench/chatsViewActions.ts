import { CHAT_VIEW_ID } from "./sidebarViews.js";

/**
 * The `+` in the CHATS pane's title bar.
 *
 * # Why this module exists at all
 *
 * The `+` moved off the machine rows and onto the CHATS row (design 2026-08-28), and "the CHATS row"
 * is two different things depending on who drew it. In the scenario frame and in browser mode
 * `ChatList` renders its own `<h2>` and the button is an ordinary React child of it. In the real
 * workbench `ChatList` is passed `heading={false}` because the view pane draws its own title -- so
 * there is no element of ours to hang a button on, and the only way to put one there is to
 * contribute a view-title action the way an extension would.
 *
 * # The registry, and why it is not a store import
 *
 * A VS Code command runs outside React, and deciding *which machine* a nameless `+` starts on needs
 * the store (`newChatTarget`). Rather than hand the workbench a store singleton, the React side
 * registers what it can do and this module calls it -- the same direction of dependency
 * `portals.tsx` uses, and for the same reason: this file must stay reachable from jsdom tests
 * without dragging in the service graph, and `components/` must stay free of VS Code.
 *
 * The two sides can arrive in either order. React mounts when the portal renders, which is after
 * `registerCustomView`; but `registerChatsViewActions` awaits dynamic imports first, so a fast mount
 * can land before the context key exists. Hence the held `enabled` and the reapply on registration.
 */

/** The command id. Namespaced like every other id we contribute, so it cannot collide with VS Code's. */
export const CHATS_NEW_CHAT_COMMAND = "cadre.chats.newChat";

/**
 * Whether the `+` has a machine to aim at.
 *
 * A context key rather than a `when` reading the store, for the reason `markdownPane` gives about
 * its own: the title toolbar evaluates its clauses itself and re-evaluates them when a key they
 * depend on changes, which is what makes the button grey out the moment the last writable machine
 * goes away rather than only when the pane is next rebuilt.
 */
export const CHATS_CAN_NEW_CHAT_KEY = "cadreChatsCanNewChat";

interface NewChatAction {
  run: () => void;
  enabled: boolean;
}

let action: NewChatAction | undefined;
let contextKey: { set(value: boolean): void; reset(): void } | undefined;

/**
 * Publish (or withdraw) what the `+` does, from React.
 *
 * Called from an effect in the chats view, so it tracks the active project's machines: switch to a
 * project whose only machine is one you cannot drive and the key goes false, which greys the button.
 * `undefined` on unmount -- a command that outlived its component and still held a closure over a
 * dead store would be worse than a missing button.
 */
export function setNewChatAction(next: NewChatAction | undefined): void {
  action = next;
  contextKey?.set(next?.enabled ?? false);
}

/**
 * Register the command, its enablement key and its place in the pane title bar.
 *
 * Returns a disposable rather than registering into a module-level list, because `views.tsx` already
 * owns a `disposables` array for exactly this and a second lifetime to reason about is a second
 * chance to leak a menu item into a torn-down workbench.
 */
export async function registerChatsViewActions(): Promise<{ dispose(): void }> {
  const [{ MenuRegistry, MenuId }, { CommandsRegistry }, { ContextKeyExpr }, { getService, IContextKeyService }] =
    await Promise.all([
      import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
      import("@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"),
      import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
      import("@codingame/monaco-vscode-api"),
    ]);

  const contextKeyService = (await getService(IContextKeyService)) as unknown as {
    createKey(key: string, value: boolean): { set(value: boolean): void; reset(): void };
  };
  // Seeded from whatever React has already published - see the header on the ordering.
  contextKey = contextKeyService.createKey(CHATS_CAN_NEW_CHAT_KEY, action?.enabled ?? false);

  const disposables = [
    CommandsRegistry.registerCommand(CHATS_NEW_CHAT_COMMAND, () => {
      // Guarded rather than trusted. The command is reachable from the palette and from a keybinding
      // a user may bind, neither of which consults the menu item's `when` - so "no machine to aim at"
      // has to be a no-op here too, not only a greyed button.
      if (action?.enabled === true) action.run();
    }),
    MenuRegistry.appendMenuItem(MenuId.ViewTitle, {
      group: "navigation",
      order: 1,
      command: {
        id: CHATS_NEW_CHAT_COMMAND,
        title: "New Chat",
        icon: { id: "add" },
        /*
          `precondition` greys the button; a `when` would remove it.

          Removed is wrong here: the case is a project listing only machines this caller cannot
          drive, and a `+` that vanishes reads as "this build has no new-chat button" rather than as
          "not on this project". Greyed keeps the affordance visible and its hover explains itself.
        */
        precondition: ContextKeyExpr.has(CHATS_CAN_NEW_CHAT_KEY),
      },
      // Scoped to our pane. `MenuId.ViewTitle` is shared by every view in the workbench, so without
      // this the `+` would appear over the Search and Source Control panes as well.
      when: ContextKeyExpr.equals("view", CHAT_VIEW_ID),
    }),
  ];

  return {
    dispose() {
      for (const disposable of disposables) disposable.dispose();
      contextKey?.reset();
      contextKey = undefined;
    },
  };
}
