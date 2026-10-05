/**
 * The sidebar view: our chat list, and nothing else.
 *
 * ## One view, in VS Code's container
 *
 * `cadre.chats` is registered into `workbench.view.explorer` - the built-in
 * container id from `contrib/files/common/files.js`; `"explorer"` is not a valid
 * id - rather than into a container of its own. A sidebar part shows one
 * container at a time, so a second container would mean a switcher nobody asked
 * for, and the explorer's is already the one the workbench opens by default.
 *
 * The views VS Code registers into that container are **deregistered on sight**
 * (see the guard below): the file tree, `workbench.explorer.fileView`, its "No
 * Folder Opened" stand-in, `workbench.explorer.emptyView`, and the Open Editors
 * list, `workbench.explorer.openEditorsView`.
 *
 * ## Where the file tree went, and what stayed
 *
 * Browsing to a file was the one thing the tree did that nothing else does, and
 * it is gone deliberately - the sidebar is a list of conversations. Everything
 * the tree *sat on top of* is untouched and still load-bearing: the workspace
 * roots (`roots.ts`), the `cadre://` filesystem provider (`fsProvider.ts`), the
 * dirty-file decorations that now show on editor tabs (`fileDecorations.ts`),
 * and every route that opens a file - a session's diff, a tool result, buddy
 * mode's restore. The worktree actions that lived on a root's context menu are
 * gone with it, but not lost: `SessionHeader` has offered Merge and Discard on
 * the session itself all along.
 *
 * ## Where the Projects pane went
 *
 * There was a third view, `cadre.projects`, holding a project / worktree /
 * session tree. It is gone: every kind of browsing it offered was duplicated -
 * its sessions by the chat list, its projects by the switcher above it - and its
 * actions (spawn, share, reconnect, "new workspace") moved to the project
 * switcher rather than being dropped. Spawn then moved again, onto each machine
 * row in the chat list; "Add checkout" is the one that *was* dropped, because
 * the spawn dialog writes the checkout it needs.
 *
 * The activity bar is **not** mounted: the rail is ours because it carries
 * sign-in, daemon and connection state that no VS Code contribution models. It
 * no longer drives view visibility at all - with one permanent view there is
 * nothing to show or hide.
 */

import { useCallback, useEffect, useState } from "react";
import { ChatList } from "../components/ChatList.js";
import { closeWorkspacePage } from "../components/workspacePages/route.js";
import { useController } from "../react/context.js";
import { openSessionEditor } from "./panes.js";
import { addPortal } from "./portals.js";
import { i18next, t, useLocale } from "../i18n/index.js";
import { reportWorkbenchProblem } from "./problems.js";
import {
  CHAT_VIEW_ID,
  EMPTY_EXPLORER_VIEW_ID,
  EXPLORER_VIEW_CONTAINER_ID,
  FILE_EXPLORER_VIEW_ID,
  OPEN_EDITORS_VIEW_ID,
} from "./sidebarViews.js";

/**
 * Where VS Code remembers which views a user hid, and the shape it remembers in.
 *
 * `ViewDescriptorsState` keys it `${container.storageId}.hidden` in
 * **profile** scope; the explorer container's `storageId` is
 * `workbench.explorer.views.state`. The value is a JSON array of
 * `{ id, isHidden, order }`, one entry per view the user has ever had an opinion
 * about.
 */
const HIDDEN_VIEWS_KEY = "workbench.explorer.views.state.hidden";
/** `StorageScope.PROFILE`, the scope that key lives in. */
const PROFILE_SCOPE = 0;
/** `StorageTarget.USER`, what VS Code writes it back as. */
const USER_TARGET = 0;

/**
 * Un-hide Chats in storage, for the profiles a previous build could leave broken.
 *
 * While Chats was `canToggleVisibility: true` the view menu could hide it, and
 * that choice outlives the build that allowed it. On this build it would be
 * unrecoverable: the container is `hideIfEmpty`, so its only view being hidden
 * takes the title bar and the menu that is the only way back, leaving an empty
 * sidebar with nothing in it to click.
 *
 * It has to be done **in storage, before registration**, and neither half is
 * optional:
 *
 * - `IViewsService` cannot do it. `updateViewDescriptorItemVisibility` returns
 *   early when `canToggleVisibility` is false, so the obvious migration - show
 *   the view once at startup - is a no-op against the very flag that makes the
 *   state unrecoverable.
 * - Registration will not undo it either. The stored state is read back as
 *   `visibleGlobal = !isHidden` with **no** `canToggleVisibility` check, and
 *   `addViews` keeps an existing `visibleGlobal` rather than reapplying
 *   `hideByDefault` - so a hidden view registers hidden and stays there.
 *
 * Writing `isHidden: false` (rather than deleting the entry) covers both orders:
 * a model that has not read storage yet initialises visible, and one that already
 * has takes the change through `onDidStorageChange`, which only visits ids the
 * stored array still mentions.
 *
 * Absent key, malformed JSON, no entry for `cadre.chats`, or an entry that is
 * already visible: nothing to do, and nothing written. That is the overwhelmingly
 * common case - this runs once per start for a fault most users never had.
 */
async function unhideChats(): Promise<void> {
  const { getService, IStorageService } = await import("@codingame/monaco-vscode-api");
  const storage = (await getService(IStorageService)) as unknown as {
    get(key: string, scope: number, fallback?: string): string | undefined;
    store(key: string, value: string, scope: number, target: number): void;
  };

  const raw = storage.get(HIDDEN_VIEWS_KEY, PROFILE_SCOPE);
  if (!raw) return;

  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // Not ours to repair. `parseStoredGlobalState` calls `JSON.parse` with no
    // catch of its own, so a value this cannot read is one VS Code cannot read
    // either - a fault well upstream of a hidden view, and not one to paper over
    // by overwriting state whose contents are unknown.
    return;
  }
  if (!Array.isArray(entries)) return;

  let changed = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const view = entry as { id?: unknown; isHidden?: unknown };
    if (view.id !== CHAT_VIEW_ID || view.isHidden !== true) continue;
    view.isHidden = false;
    changed = true;
  }
  if (!changed) return;

  storage.store(HIDDEN_VIEWS_KEY, JSON.stringify(entries), PROFILE_SCOPE, USER_TARGET);
}

/**
 * Takes no props: the pane is created by VS Code, so there is nowhere to thread a
 * callback in from. It reads the controller from context instead - which works
 * precisely because the portal keeps it inside the app's React tree (see
 * `portals.tsx`).
 *
 * ## Why the tab is opened here and not left to `AppShell`
 *
 * `openSession` only *selects*: `AppShell` mirrors the selection onto the editor
 * area from an effect keyed on `activeSessionId`, so a click that does not change
 * that value moves nothing. Opening the new chat is exactly that case - it leaves
 * `activeSessionId` alone by design (`draftPane.ts`) - so clicking the row of the
 * chat you pressed `+` from used to do nothing at all: the draft stayed on screen,
 * and the one conversation in the list you could not get back to was the one you
 * had just left. Every *other* row worked, which is why it reads as "sessions on
 * this machine are stuck" - the chat you came from is on the machine you are
 * looking at.
 *
 * So the click says both halves itself. No `kind`, which `panes.openSession`
 * documents as "just put the conversation on screen": a tab already open is
 * focused rather than dragged back to the transcript from the terminal the reader
 * was working in. The draft is then thrown away by its tab closing, in buddy mode
 * by the layout enforcer and in `workbench` mode not at all - the existing rule,
 * not a new one.
 */
function ChatsView({ body }: { body: HTMLElement }) {
  const controller = useController();
  const headingHost = useOwnedPaneTitle(body);
  /*
    The pane's title, in the current language, from inside the pane. The `languageChanged` hook in
    `registerSidebarViews` retitles a pane that exists; this covers the one that did not yet -- a
    sidebar first shown after the locale moved (or after a late catalog landed) would otherwise be
    created with the registration-time title and never hear another event.
  */
  const locale = useLocale();
  useEffect(() => {
    void retitleChatsPane(t("session.chatList.heading")).catch((error: unknown) => {
      console.warn("[cadre] could not retitle the projects pane", error);
    });
  }, [locale]);
  /*
    Stable, because `SessionRow` is `memo`ised and this is one of its props: an inline arrow is a new
    identity on every render of this component, which would make every row's shallow compare fail
    and undo the memo. It happens to be safe today -- this component does not subscribe to session
    state, so it does not re-render during a title storm -- but a prop that only works because its
    owner is currently quiet is a memo waiting to be silently switched off.
  */
  const openSession = useCallback((id: string) => {
    /*
     * A row press is a request for a conversation, so any workspace page over the editor area
     * goes. `WorkspacePageHost` already closes on an active-session *change*, which covers
     * every other route into a chat - but not this one: pressing the row you are already in
     * changes nothing to notice, and leaving the page up would make the highlighted row the
     * one chat in the list you could not get back to.
     */
    closeWorkspacePage();
    controller.openSession(id);
    void openSessionEditor(id).catch((error: unknown) => {
      // The reader clicked a chat and no tab appeared. Reported for the reason `AppShell`
      // reports the same failure: nothing else on screen would say why.
      reportWorkbenchProblem("Could not open the session", error);
    });
  }, [controller]);
  return (
    <ChatList
      /*
        PROJECTS and its `+` are drawn by `ChatList`, into the pane's own title strip, in place of
        VS Code's label and its codicon `+` -- see `useOwnedPaneTitle`.
      */
      headingHost={headingHost}
      onOpenSession={openSession}
    />
  );
}

/** Set on the pane's title strip while `ChatList` draws its heading into it; `styles.css` keys on it. */
export const OWNED_TITLE_CLASS = "cadre-owned-title";

/**
 * The pane's title strip, taken over so `ChatList` can draw PROJECTS and its `+` there.
 *
 * Into a host `<div>` of ours appended to VS Code's `.composite.title`, rather than into the strip
 * itself: VS Code owns that element's own children and rewrites them (a retitle replaces the label),
 * and React would fight it for them. The strip is marked with {@link OWNED_TITLE_CLASS} so the
 * stylesheet hides VS Code's label and actions beside ours. Both are undone on unmount, so a pane
 * that is torn down and rebuilt does not inherit a hidden title with nothing in it.
 *
 * `null` until the strip is found. The body is handed to `renderBody` before VS Code has necessarily
 * attached it, so the lookup runs after mount and retries for a few frames; if the strip never
 * appears the heading is drawn nowhere -- the empty-state copy and the machine page's Create
 * project still reach the same panel, so that is a lost shortcut rather than a lost feature, and it
 * is said in the console.
 */
function useOwnedPaneTitle(body: HTMLElement): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    let owned: { strip: Element; host: HTMLElement } | undefined;
    const find = () => {
      const strip = body.closest(".part.sidebar")?.querySelector(":scope > .composite.title");
      if (!strip) {
        if (++tries < 60) frame = requestAnimationFrame(find);
        else console.warn("[cadre] the projects pane has no title strip to draw its heading into");
        return;
      }
      const element = document.createElement("div");
      element.className = "cadre-owned-title-host";
      strip.classList.add(OWNED_TITLE_CLASS);
      strip.append(element);
      owned = { strip, host: element };
      setHost(element);
    };
    find();
    return () => {
      cancelAnimationFrame(frame);
      if (owned) {
        owned.host.remove();
        owned.strip.classList.remove(OWNED_TITLE_CLASS);
      }
      setHost(null);
    };
  }, [body]);
  return host;
}

/**
 * Retitle the lone sidebar pane, whose title bar shows `singleViewPaneContainerTitle`.
 *
 * VS Code has no setter for that field: the pane copies it from its construction options and
 * `ViewPaneContainer.getTitle` reads it back off the pane. So the copy is replaced on the pane
 * itself, and `updateTitle` fires the title-area change that makes the container re-read it. A pane
 * that is not open (or a VS Code whose pane has stopped carrying the field) is left alone.
 */
async function retitleChatsPane(title: string): Promise<void> {
  const { getService, IViewsService } = await import("@codingame/monaco-vscode-api");
  const views = (await getService(IViewsService)) as unknown as { getViewWithId(id: string): unknown };
  const pane = views.getViewWithId(CHAT_VIEW_ID) as
    | { _singleViewPaneContainerTitle?: string; updateTitle?: (title: string) => void }
    | null
    | undefined;
  if (!pane || typeof pane.updateTitle !== "function" || !("_singleViewPaneContainerTitle" in pane)) return;
  // Already right: `updateTitle` relayouts the title area, which shifts whatever the editor area is
  // measuring (the markdown pane's scroll sync noticed), so a no-op must stay a no-op.
  if (pane._singleViewPaneContainerTitle === title) return;
  pane._singleViewPaneContainerTitle = title;
  pane.updateTitle(title);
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

  // Before the view is registered, so the descriptor's state initialises from a
  // repaired memento rather than needing to be corrected afterwards. Caught
  // rather than propagated: this repairs a fault most profiles do not have, and
  // failing it should not cost everyone their sidebar.
  try {
    await unhideChats();
  } catch (error) {
    console.warn("[cadre] could not check whether the chat view was left hidden", error);
  }

  /*
    What the sidebar's title bar says, and why it takes a wrapper to say it.

    With one view in the container, `ViewPaneContainer` merges the two: the pane
    header disappears and the title bar shows the pair, which `getTitle()`
    composes as `${container}: ${pane}`. The explorer container is registered
    `alwaysUseContainerInfo: true` (`explorerViewlet.js`), pinning its half to
    "Explorer", so the bar over a list of conversations would read
    "EXPLORER: CHATS".

    `getTitle` consults one field before it composes anything -
    `singleViewPaneContainerTitle`, typed on `IViewDescriptor`. But it does not
    read the descriptor: `onDidAddViewDescriptors` copies the field into the
    pane's construction options and `getTitle` reads it back off the *pane*. And
    `ViewsRegistry.registerViews` fires `onViewsRegistered` **synchronously**, so
    by the time `registerCustomView` returns, the pane already exists and has
    already taken its copy - which is why setting the field on the registered
    descriptor afterwards renders "EXPLORER: CHATS" and no test below the browser
    can tell. The field has to be there *before* `registerViews` is entered.

    `registerCustomView` builds the descriptor itself and does not forward the
    field, so the write is threaded through the one call it makes, for the length
    of that call only. Narrow, synchronous, and restored in a `finally` so a throw
    cannot leave the registry patched.

    Restored to the *shape* it had, not just the behaviour: `registerViews` is a
    class method, so it lives on the prototype and the registry has no own
    property by that name. Assigning the original back would leave one shadowing
    it forever - a patch that outlives the call it was scoped to. Hence
    delete-or-reassign on the way out.
  */
  // The section's title, "Projects", after the Codex app's sidebar. VS Code takes its copy here;
  // `retitleChatsPane` below keeps it in step with the locale afterwards.
  const title = t("session.chatList.heading");
  const patched = viewRegistry as { registerViews: typeof viewRegistry.registerViews };
  const registerViews = patched.registerViews;
  const ownBefore = Object.hasOwn(patched, "registerViews");
  patched.registerViews = (views, target) => {
    for (const view of views) {
      if (view.id !== CHAT_VIEW_ID) continue;
      (view as { singleViewPaneContainerTitle?: string }).singleViewPaneContainerTitle = title;
    }
    registerViews.call(viewRegistry, views, target);
  };

  let chatsView: { dispose(): void };
  try {
    chatsView = registerCustomView({
      id: CHAT_VIEW_ID,
      name: title,
      // Below zero, so chats sit above everything VS Code registers (0 and 1) in
      // the moments before the guard below takes those away.
      order: -2,
      location: ViewContainerLocation.Sidebar,
      viewContainer: container,
      collapsed: false,
      canMoveView: true,
      /*
        Permanently visible, and that is a safety property rather than a policy.
        This is the container's only view, `hideIfEmpty: true`, so hiding it
        would hide the container - taking the title bar, and with it the "which
        views are shown" menu that is the only way back. The user would be left
        with an empty sidebar and no affordance in it. There is also nothing left
        for a toggle to *do*: a sidebar with one section does not have sections.
      */
      canToggleVisibility: false,
      renderBody: (body) => addPortal(body, <ChatsView body={body} />),
    });
  } finally {
    if (ownBefore) patched.registerViews = registerViews;
    else delete (patched as Partial<typeof patched>).registerViews;
  }

  const disposables = [chatsView];

  /*
    Keep the title in the reader's language. VS Code copied it at registration, and the locale can
    change after that: a switch in Settings, or a non-English catalog that landed after this ran (the
    i18n bootstrap is not awaited before the workbench starts). Without this the title bar would
    stay "Projects" while the empty-state sentence under it, which names the title, was translated.
  */
  const onLanguageChanged = () => {
    void retitleChatsPane(t("session.chatList.heading")).catch((error: unknown) => {
      console.warn("[cadre] could not retitle the projects pane", error);
    });
  };
  i18next.on("languageChanged", onLanguageChanged);
  disposables.push({ dispose: () => i18next.off("languageChanged", onLanguageChanged) });
  if (t("session.chatList.heading") !== title) onLanguageChanged();

  /**
   * Drop VS Code's own views from this container, and **keep** dropping them.
   *
   * Three of them, for one reason each:
   *
   * - `workbench.explorer.fileView`, the file tree. Deleted from the sidebar
   *   deliberately; see this module's header for what stayed behind it.
   * - `workbench.explorer.emptyView`, the "No Folder Opened" stand-in. Its only
   *   affordances are **Open Folder** and **Open Recent**, wired to commands
   *   this app does not implement, and a pair of dead buttons is worse than
   *   nothing at all.
   * - `workbench.explorer.openEditorsView`, the Open Editors list. Registered
   *   unconditionally alongside the other two, and easy to miss because it is
   *   `hideByDefault: true` - so it is invisible until something shows it, and
   *   two things can: it is `canToggleVisibility: true`, so the title bar's
   *   context menu offers it, and a profile that switched it on under any build
   *   of any VS Code has it on here too. Either way the sidebar gains a second
   *   pane, which un-merges the container and puts "EXPLORER" back over a list
   *   of conversations - and the pane itself duplicates the editor tabs.
   *
   * A one-shot deregistration is not enough for any of them, and the gap is
   * invisible until the workspace changes shape.
   * `ExplorerViewletViewsContribution` re-registers from
   * `onDidChangeWorkspaceFolders` and `onDidChangeWorkbenchState` - Open Editors
   * whenever it is absent, the tree whenever the folder count is above zero, the
   * placeholder whenever it reaches zero - so with roots coming and going
   * (`syncWorkspaceRoots`) all three reappear the moment a user adds or removes a
   * project. Hence a guard rather than a call.
   *
   * It cannot loop: `deregisterViews` fires `onViewsDeregistered`, not
   * `onViewsRegistered`.
   */
  type ViewDescriptor = ReturnType<typeof viewRegistry.getViews>[number];
  const DROPPED = new Set<string>([FILE_EXPLORER_VIEW_ID, EMPTY_EXPLORER_VIEW_ID, OPEN_EDITORS_VIEW_ID]);
  let evicted: ViewDescriptor[] = [];
  const dropViews = () => {
    const found = viewRegistry.getViews(container).filter((view) => DROPPED.has(view.id));
    if (found.length === 0) return;
    // Replaced, not accumulated. The tree and the placeholder are mutually
    // exclusive - VS Code registers whichever the current folder count calls for
    // and deregisters the other - so remembering every descriptor ever evicted
    // would have `dispose` hand back both at once, a state VS Code never
    // produces. The latest eviction is the one that matches the workspace now.
    evicted = found;
    viewRegistry.deregisterViews(found, container);
  };
  dropViews();
  const evictionGuard = viewRegistry.onViewsRegistered(() => dropViews());

  registered = {
    dispose() {
      evictionGuard.dispose();
      for (const disposable of disposables) disposable.dispose();
      if (evicted.length > 0) viewRegistry.registerViews(evicted, container);
      registered = undefined;
    },
  };
  return registered;
}
