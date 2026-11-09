/**
 * The half of buddy mode that talks to VS Code.
 *
 * `buddyLayout.ts` holds the rules and the loop; this holds the adapter that lets
 * that loop see `IEditorGroupsService` as four verbs and six facts. The split is
 * the point: everything here needs a running workbench and is exercised by
 * `e2e/workbench.spec.ts` and the buddy scenarios, while everything there is a unit
 * test with a fake.
 *
 * Nothing in this file decides *what* the layout should be. If you find yourself
 * writing a rule here, it belongs in `planBuddyLayout` where it can be tested.
 */

import type { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  BUDDY_UNDIRECTED,
  buddyStacked,
  createBuddyLayout,
  directBuddyOpens,
  logicalGroupOrder,
  type BuddyEditor,
  type BuddyLayoutHandle,
  type BuddyMemoryStore,
  type BuddyOpenDirection,
  type BuddyOpenHost,
  type BuddySnapshot,
  type BuddySwapReport,
  type BuddyWorkbench,
} from "./buddyLayout.js";
import { pluginLevelOf, type PluginAnchors } from "@cadre/protocol";
import { isWorkbenchStarted } from "./host.js";
import { setEditorLayoutEnforced } from "./layoutPolicy.js";
import { SESSION_EDITOR_TYPE_ID, sessionRefFromResource } from "./panes.js";
import { IMAGE_PANE_TYPE_ID } from "./imageColumn.js";
import { MCP_PANE_TYPE_ID } from "./mcpColumn.js";
import { PREVIEW_PLACEHOLDER_TYPE_ID, planPreviewToggle } from "./previewColumn.js";
import { registerPreviewPane } from "./previewPane.js";
import { installPreviewSplit } from "./splitGuard.js";
import { installSessionTitleMenu } from "./sessionTitleMenu.js";
import { t } from "../i18n/index.js";
import { shellRefFromResource } from "./shellPane.js";
import { subagentRefFromResource } from "./subagentPane.js";

interface Disposable {
  dispose(): void;
}

/** Enough of `IEditorGroup` for the adapter, so nothing here needs the class. */
interface GroupLike {
  readonly id: number;
  readonly editors: readonly EditorLike[];
  readonly activeEditor: EditorLike | null;
  moveEditor(editor: EditorLike, target: GroupLike, options?: unknown): boolean;
  closeEditors(editors: readonly EditorLike[]): Promise<boolean>;
  onDidModelChange(listener: () => void): Disposable;
  onDidActiveEditorChange(listener: () => void): Disposable;
}

interface EditorLike {
  readonly typeId?: string;
  readonly resource?: URI;
  isDirty?(): boolean;
}

export interface BuddyLayoutDeps {
  activeSessionId(): string | undefined;
  watchActiveSession(listener: (sessionId: string | undefined) => void): () => void;
  memory: BuddyMemoryStore;
  report(what: string, error: unknown): void;
  onSwap?(report: BuddySwapReport): void;
  /**
   * Whether the roster still holds a session, for I4's "does this remembered reference still
   * exist" check on a **subagent** tab (`subagentPane.tsx`). Those are references with a resource,
   * so the memory records them like files - but `cadre-subagent:` has no file system provider, and
   * asking `IFileService` would throw, read as "gone", and quietly drop the tab on every session
   * switch. See {@link subagentExists}.
   */
  sessionExists(sessionId: string): boolean;
}

/**
 * The `exists` answer for a remembered reference: the store for a subagent or a shell, the file
 * service for everything else. Split out so the one rule this file adds is a unit test rather than
 * a workbench.
 *
 * A shell (`cadre-shell:/<sessionId>/<taskId>`, `shellPane.tsx`) exists while its *session* does:
 * the row is read off that session's transcript, and a tab whose row has scrolled out of the held
 * window still opens and explains itself, which beats dropping it on every session switch.
 */
export function subagentExists(
  resource: string,
  deps: { sessionExists(sessionId: string): boolean },
  parse: (resource: string) => URI,
): boolean | undefined {
  const uri = parse(resource);
  const ref = subagentRefFromResource(uri) ?? shellRefFromResource(uri);
  return ref === undefined ? undefined : deps.sessionExists(ref.sessionId);
}

/**
 * The live handle, module scoped.
 *
 * One window has one editor part, so a second enforcer would be two writers of one
 * layout - each reacting to the other's moves, which is the loop §2.1 warns about
 * with two participants instead of one. Starting a second disposes the first.
 * It is also what {@link buddyLayoutSettled} needs: the scenarios have to wait for
 * the arrangement before they take a screenshot, and they have no other handle.
 */
let live: BuddyLayoutHandle | undefined;

export function activeBuddyLayout(): BuddyLayoutHandle | undefined {
  return live;
}

/** Resolve once the layout is arranged. Immediate when buddy mode is not running. */
export async function buddyLayoutSettled(): Promise<void> {
  await live?.settled();
}

/**
 * Start enforcing buddy mode against the real editor part.
 *
 * Resolves to an inert handle when there is no workbench, exactly as
 * `initSessionPanes` does - so `AppShell` can call this without knowing whether the
 * service graph exists, and a jsdom test that renders the shell never reaches it.
 */
export async function attachBuddyLayout(deps: BuddyLayoutDeps): Promise<BuddyLayoutHandle> {
  if (!isWorkbenchStarted()) {
    return { settled: async () => {}, enforcing: () => false, dispose: () => {} };
  }
  const {
    getService, IEditorGroupsService, IEditorService, IFileService, IContextKeyService, IConfigurationService,
    GroupDirection, GroupOrientation, GroupsOrder,
  } = await import("@codingame/monaco-vscode-api");
  const { URI: Uri } = await import("@codingame/monaco-vscode-api/vscode/vs/base/common/uri");
  const { CommandsRegistry } = await import(
    "@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands"
  );
  const [{ MenuRegistry, MenuId }, { ContextKeyExpr }] = await Promise.all([
    import("@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions"),
    import("@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey"),
  ]);
  const groupsService = await getService(IEditorGroupsService);
  const editorService = await getService(IEditorService);
  const fileService = await getService(IFileService);
  const contextKeys = await getService(IContextKeyService);
  const configuration = await getService(IConfigurationService);
  /*
    **The Split Editor button's icon, and its menu's "Split Right/Down", follow this key** (VS Code
    binds it to `workbench.editor.openSideBySideDirection`). Stacked, the previewer that button opens
    goes *above* the chat, so a side-by-side icon would describe the wrong thing (owner,
    2026-10-24). Buddy mode owns the layout, so it owns the key while it runs, and hands it back to
    the setting when it stops.
  */
  const configuredVertically = (): boolean =>
    configuration.getValue("workbench.editor.openSideBySideDirection") === "down";
  const splitVertically = contextKeys.createKey<boolean>("splitEditorsVertically", configuredVertically());
  // The editor part restores its persisted layout during `initialize`; arranging
  // before that lands would move tabs the restore is about to bring back.
  await groupsService.mainPart.whenRestored;

  /**
   * Keys are minted per snapshot and resolved through this map.
   *
   * A resource will not do: the same file can be open in two groups, and two
   * editors that shared a key would be one editor to the planner - so a correction
   * aimed at the copy in the left group could move the copy in the right one.
   */
  const byKey = new Map<string, { group: GroupLike; editor: EditorLike }>();

  /** The editor area's width, `0` until it has been laid out. */
  function editorWidth(): number {
    return groupsService.mainPart.contentDimension.width;
  }

  /** Whether the editor area is narrow enough that the reference group goes on top of the chat. */
  function wantStacked(): boolean {
    return buddyStacked(editorWidth());
  }

  const holdsSession = (group: GroupLike): boolean =>
    group.editors.some((editor) => sessionIdOf(editor) !== undefined);

  /** A pair laid out top-to-bottom - buddy mode's stacking, or a pair the user arranged that way. */
  function vertical(): boolean {
    return groupsService.count === 2 && groupsService.orientation === GroupOrientation.VERTICAL;
  }

  /** Session first, reference second, however they are drawn - see {@link logicalGroupOrder}. */
  function orderedGroups(): GroupLike[] {
    return logicalGroupOrder(groupsService.getGroups(GroupsOrder.GRID_APPEARANCE) as unknown as GroupLike[], vertical(), holdsSession);
  }

  /** Where a new reference group goes from the session group: above it when stacked, else beside it. */
  function referenceDirection() {
    return wantStacked() ? GroupDirection.UP : GroupDirection.RIGHT;
  }

  /**
   * Put the two groups where the editor area's width says: the reference group above the chat on a
   * narrow area, beside it on a wide one. A move, never a close - both groups keep every editor.
   * Idempotent, so the layout events it causes come back here and stop.
   */
  function arrange(): void {
    const groups = groupsService.getGroups(GroupsOrder.GRID_APPEARANCE) as unknown as GroupLike[];
    if (groups.length !== 2) return;
    // A maximized pane is the reader's choice of view; moving groups under it would undo it. The
    // restore lays the part out again, which brings this back.
    if (groupsService.mainPart.hasMaximizedGroup()) return;
    // Not laid out yet: no width is not "wide". The first layout event brings this back.
    if (editorWidth() <= 0) return;
    const stacked = wantStacked();
    const isVertical = groupsService.orientation === GroupOrientation.VERTICAL;
    // The chat's group is the one holding a session; before the loop has placed one, the planner's.
    const session = groups.find(holdsSession) ?? logicalGroupOrder(groups, isVertical, holdsSession)[0]!;
    const reference = groups.find((group) => group !== session)!;
    if (stacked && isVertical && groups[0] === reference) return;
    if (!stacked && !isVertical && groups[0] === session) return;
    groupsService.moveGroup(reference as never, session as never, stacked ? GroupDirection.UP : GroupDirection.RIGHT);
  }
  /*
    On a fresh task, never inside the event: a layout pass or a group being added is not a moment to
    move groups in, and the enforcement loop defers its own corrections for the same reason.
  */
  let arrangeTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set when buddy mode stops: a move queued before then is the user's layout now, not ours. */
  let arrangeStopped = false;
  function arrangeSoon(): void {
    if (arrangeStopped || arrangeTimer !== undefined) return;
    arrangeTimer = setTimeout(() => {
      arrangeTimer = undefined;
      if (arrangeStopped) return;
      // With one group as well as two: the button is what opens the second one.
      if (editorWidth() > 0) splitVertically.set(wantStacked());
      arrange();
    }, 0);
  }

  /**
   * The session an editor *is*, if it is one.
   *
   * Read off the resource rather than off the class, so it answers for an untyped
   * input (`{ resource }`) as well as for a live `SessionEditorInput` - which is
   * what {@link BuddyOpenDirection.roleOf} is handed, and it can be either.
   */
  function sessionIdOf(editor: EditorLike | undefined): string | undefined {
    const resource = editor?.resource;
    if (!resource || typeof (resource as { scheme?: unknown }).scheme !== "string") return undefined;
    return sessionRefFromResource(resource)?.sessionId;
  }

  function describe(editor: EditorLike, group: GroupLike, index: number): BuddyEditor {
    const resource = editor.resource?.toString();
    const key = `${group.id}::${index}::${resource ?? editor.typeId ?? "editor"}`;
    byKey.set(key, { group, editor });
    const sessionId = sessionIdOf(editor);
    const dirty = editor.isDirty?.() === true ? { dirty: true as const } : {};
    // A session editor's resource is identity, never storage (see `panes.tsx`), so it
    // is deliberately not carried into the memory: I4 remembers references, and a
    // `cadre-session:` URI handed to `openReference` would have nothing to read.
    if (sessionId !== undefined) return { key, sessionId, ...dirty };
    // The previewer's placeholder for exactly the same reason - `cadre-preview:/empty` names no
    // file and has no provider - with the flag that tells `planBuddyLayout` to close it once a real
    // file has taken its place. See `previewColumn.ts`.
    if (editor.typeId === PREVIEW_PLACEHOLDER_TYPE_ID) return { key, placeholder: true, ...dirty };
    // The MCP column: no resource, and **not** a placeholder. Resource-less so I4 never tries to
    // reopen `cadre-mcp:/status` as a file and never closes it on a session switch — it follows
    // the active session by itself (`mcpPane.tsx`). Not flagged as a placeholder because a real
    // file arriving must not close it: it is content, not an empty state waiting for some.
    if (editor.typeId === MCP_PANE_TYPE_ID) return { key, ...dirty };
    // An image opened from a chat: resource-less for the same reason. `cadre-image:` names no file
    // (`imageColumn.ts`), and the reader kept it on purpose, so a session switch must not close it.
    if (editor.typeId === IMAGE_PANE_TYPE_ID) return { key, ...dirty };
    // A project-level plugin tab keeps its checkout and survives chat switches, like the MCP column;
    // a session-level one carries its directory too now, but belongs to its chat and goes with it.
    if (editor.resource?.scheme === "cadre-plugin" && pluginLevelOf(editor as unknown as PluginAnchors) === "project") return { key, ...dirty };
    return { key, ...(resource === undefined ? {} : { resource }), ...dirty };
  }

  const workbench: BuddyWorkbench = {
    snapshot(): BuddySnapshot {
      byKey.clear();
      const groups = orderedGroups().map((group) => {
        const editors = group.editors.map((editor, index) => describe(editor, group, index));
        const activeIndex = group.activeEditor ? group.editors.indexOf(group.activeEditor) : -1;
        const activeKey = activeIndex >= 0 ? editors[activeIndex]?.key : undefined;
        return {
          key: String(group.id),
          editors,
          ...(activeKey === undefined ? {} : { activeKey }),
        };
      });
      return { groups };
    },
    addReferenceGroup() {
      const [first] = orderedGroups();
      if (!first) return;
      groupsService.addGroup(first as never, referenceDirection());
    },
    removeGroup(groupKey) {
      groupsService.removeGroup(Number(groupKey));
    },
    moveEditor(editorKey, groupKey) {
      const held = byKey.get(editorKey);
      const target = orderedGroups().find((group) => String(group.id) === groupKey);
      if (!held || !target || held.group === target) return;
      // `preserveFocus`, because a correction is not a navigation: the user dragged a
      // tab or opened a file, and moving it back must not also move the cursor out of
      // whatever they were typing in.
      held.group.moveEditor(held.editor, target, { preserveFocus: true });
    },
    async closeEditors(editorKeys) {
      const perGroup = new Map<GroupLike, EditorLike[]>();
      for (const key of editorKeys) {
        const held = byKey.get(key);
        if (!held) continue;
        const list = perGroup.get(held.group) ?? [];
        list.push(held.editor);
        perGroup.set(held.group, list);
      }
      for (const [group, editors] of perGroup) await group.closeEditors(editors);
    },
    async exists(resource) {
      const held = subagentExists(resource, deps, (raw) => Uri.parse(raw));
      if (held !== undefined) return held;
      return fileService.exists(Uri.parse(resource));
    },
    async openReference(resource, { active }) {
      await editorService.openEditor({
        resource: Uri.parse(resource),
        options: { pinned: true, preserveFocus: true, inactive: !active },
      });
    },
    onDidChange(listener) {
      return watchEditorGroups(groupsService as never, listener);
    },
  };

  /**
   * What a Split Editor press does: open the previewer, close it, or focus it.
   *
   * The read is its own, keyless one - **not** `workbench.snapshot()` - for the reason
   * `direction.snapshot()` gives at length below: that call clears and refills `byKey`, which the
   * enforcement loop resolves its pending moves through, and re-keying underneath a loop that is
   * mid-step drops a correction with no sign that it happened. A press can land in that window,
   * because a press is one of the things the loop is reacting to. So the map below is local, lives
   * for one press, and is thrown away.
   *
   * Only the three verbs are here. *Which* of them a press deserves is `planPreviewToggle`'s, so
   * that the rule the user notices - a press never closes a file tab - is table-tested.
   */
  async function togglePreview(): Promise<void> {
    const held = new Map<string, { group: GroupLike; editor: EditorLike }>();
    const snapshot: BuddySnapshot = {
      groups: orderedGroups().map((group) => ({
        key: String(group.id),
        editors: group.editors.map((editor, index) => {
          const key = `${group.id}::${index}`;
          held.set(key, { group, editor });
          const sessionId = sessionIdOf(editor);
          if (sessionId !== undefined) return { key, sessionId };
          const placeholder = editor.typeId === PREVIEW_PLACEHOLDER_TYPE_ID;
          return { key, ...(placeholder ? { placeholder: true } : {}) };
        }),
      })),
    };

    const plan = planPreviewToggle(snapshot);
    if (plan.kind === "open") {
      // No group named: `directBuddyOpens` routes a reference into the right column and makes it
      // if it is not there, which is the whole reason the empty state is an editor.
      await (await registerPreviewPane()).open();
      return;
    }
    if (plan.kind === "close") {
      const perGroup = new Map<GroupLike, EditorLike[]>();
      for (const key of plan.editorKeys) {
        const entry = held.get(key);
        if (!entry) continue;
        const list = perGroup.get(entry.group) ?? [];
        list.push(entry.editor);
        perGroup.set(entry.group, list);
      }
      // Closing the last editor in the right group leaves it empty, which I2 forbids and the
      // enforcement loop removes a task later. That removal is the column closing, and letting the
      // loop do it is what keeps this from being a second writer of the layout.
      for (const [group, editors] of perGroup) await group.closeEditors(editors);
      return;
    }
    // Found by the editor rather than by the group it was in when the plan was made: the
    // enforcement loop can move a stray file out of the session group between that read and this
    // line, and activating the group it *was* in would put the focus on the chat. An editor that
    // has gone entirely in that window is left alone - the next press reads again and decides
    // again, which is cheaper than guessing what the user meant about an editor that is not there.
    const focused = held.get(plan.editorKey);
    const target = focused ? orderedGroups().find((group) => group.editors.includes(focused.editor)) : undefined;
    if (target) groupsService.activateGroup(target as never);
  }

  live?.dispose();
  const unarrange = [
    groupsService.mainPart.onDidLayout(arrangeSoon),
    // VS Code re-sets the split key from this setting when it changes; a fresh task puts ours back.
    configuration.onDidChangeConfiguration((event: { affectsConfiguration(key: string): boolean }) => {
      if (event.affectsConfiguration("workbench.editor.openSideBySideDirection")) arrangeSoon();
    }),
    (groupsService as unknown as { onDidAddGroup(listener: () => void): Disposable }).onDidAddGroup(arrangeSoon),
  ];
  arrangeSoon();
  let undirect: (() => void) | undefined;
  let unguard: (() => void) | undefined;
  let maximizeEntry: Disposable | undefined;
  let maximizeStackedEntry: Disposable | undefined;
  let sessionMenu: Disposable | undefined;
  const handle = createBuddyLayout({
    workbench,
    memory: deps.memory,
    activeSessionId: deps.activeSessionId,
    watchActiveSession: deps.watchActiveSession,
    report: deps.report,
    onStopped() {
      // The layout is the user's again: no more stacking on their behalf.
      arrangeStopped = true;
      clearTimeout(arrangeTimer);
      arrangeTimer = undefined;
      splitVertically.set(configuredVertically());
      for (const disposable of unarrange.splice(0)) disposable.dispose();
      undirect?.();
      undirect = undefined;
      unguard?.();
      unguard = undefined;
      maximizeEntry?.dispose();
      maximizeEntry = undefined;
      maximizeStackedEntry?.dispose();
      maximizeStackedEntry = undefined;
      // A hoisted header that outlives this (a degraded layout keeps buddy mode) draws its own "…" again.
      sessionMenu?.dispose();
      sessionMenu = undefined;
      // The layout is the user's again, so a feature that needs a column of its own may offer
      // itself again. Here rather than in `AppShell`'s cleanup because **degrading** stops
      // enforcement too (§5), and a Side by side left hidden by an enforcer that gave up would be
      // the mirror of the bug the flag exists to fix.
      setEditorLayoutEnforced(false);
    },
    ...(deps.onSwap ? { onSwap: deps.onSwap } : {}),
  });
  live = handle;
  // Paired with the `onStopped` above, and set here rather than in `AppShell` for the same reason:
  // this is the line after which the groups are arranged for the user rather than by them. The
  // early return at the top of this function never reaches it, so a window with no workbench is
  // correctly reported as unenforced.
  setEditorLayoutEnforced(true);
  // Same edge, and for the same reason - but a command rather than a context key, because VS Code's
  // own Split Editor button carries a `when` we do not own. See `splitGuard.ts`.
  unguard = installPreviewSplit(CommandsRegistry, { togglePreview });
  // The hoisted session header's "…" items, moved into the group's own "More Actions…" so the strip
  // has one menu, right of Split Editor. See `sessionTitleMenu.ts`.
  sessionMenu = installSessionTitleMenu({
    MenuRegistry,
    EditorTitle: MenuId.EditorTitle,
    CommandsRegistry,
    ContextKeyExpr,
    contextKeys,
    sessionEditorTypeId: SESSION_EDITOR_TYPE_ID,
    titles: {
      merge: t("session.sessionHeader.merge"),
      discard: t("session.sessionHeader.discard"),
      "open-review": t("session.sessionHeader.openReview"),
      branch: t("session.branch.headerFromHere"),
      close: t("session.sessionHeader.closeInMenu"),
    },
  });
  // VS Code already contributes the restore button while a group is maximized. Add only
  // the entry button in the layout toolbar, which stays visible when the chat has focus.
  // activeEditor is scoped to each group's title. The native command hides the chat without
  // moving or recreating either pane.
  maximizeEntry = MenuRegistry.appendMenuItem(MenuId.EditorTitleLayout, {
    group: "navigation",
    order: -1e4,
    command: {
      id: "workbench.action.toggleMaximizeEditorGroup",
      title: "Maximize Right Pane",
      icon: { id: "screen-full" },
    },
    when: ContextKeyExpr.and(
      ContextKeyExpr.has("editorPartMultipleEditorGroups"),
      ContextKeyExpr.not("editorPartMaximizedEditorGroup"),
      ContextKeyExpr.notEquals("activeEditor", SESSION_EDITOR_TYPE_ID),
      ContextKeyExpr.not("splitEditorsVertically"),
    ),
  });
  // The same button over a stacked pair, where the reference pane is the top one.
  maximizeStackedEntry = MenuRegistry.appendMenuItem(MenuId.EditorTitleLayout, {
    group: "navigation",
    order: -1e4,
    command: {
      id: "workbench.action.toggleMaximizeEditorGroup",
      title: "Maximize Top Pane",
      icon: { id: "screen-full" },
    },
    when: ContextKeyExpr.and(
      ContextKeyExpr.has("editorPartMultipleEditorGroups"),
      ContextKeyExpr.not("editorPartMaximizedEditorGroup"),
      ContextKeyExpr.notEquals("activeEditor", SESSION_EDITOR_TYPE_ID),
      ContextKeyExpr.has("splitEditorsVertically"),
    ),
  });

  const direction: BuddyOpenDirection = {
    /**
     * A second, keyless read of the groups - **not** `workbench.snapshot()`.
     *
     * That one clears and refills `byKey`, which the enforcement loop resolves its
     * moves through between taking a snapshot and applying a step. An open can land
     * in that window (it is what the loop is reacting to), and re-keying underneath
     * it would make `moveEditor` find nothing and drop a correction silently. This
     * needs group order and "does this group hold a session" and nothing else.
     */
    snapshot() {
      return {
        groups: orderedGroups().map((group) => ({
          key: String(group.id),
          editors: group.editors.map((editor, index) => {
            const sessionId = sessionIdOf(editor);
            return { key: `${group.id}::${index}`, ...(sessionId === undefined ? {} : { sessionId }) };
          }),
        })),
      };
    },
    roleOf: (editor) => (sessionIdOf(editor as EditorLike | undefined) === undefined ? "reference" : "session"),
    enforcing: () => handle.enforcing(),
    splitReferenceGroup() {
      const [first] = orderedGroups();
      if (!first) return undefined;
      // The same split the loop would have made a task later (`addReferenceGroup`),
      // made now so the editor can be opened into it rather than moved into it.
      const added = groupsService.addGroup(first as never, referenceDirection()) as unknown as
        | GroupLike
        | undefined;
      return added === undefined ? undefined : String(added.id);
    },
    // The id rather than the group - see `BuddyOpenDirection.preferredGroup`. Looked up
    // here so a key for a group that has already gone answers "nothing to direct"
    // rather than handing VS Code a number it will fall back from.
    preferredGroup: (groupKey) => orderedGroups().find((group) => String(group.id) === groupKey)?.id,
    report: deps.report,
  };
  try {
    undirect = directBuddyOpens(editorService as unknown as BuddyOpenHost, direction);
  } catch (error) {
    // Not fatal, by design: without the decoration every open still lands, and the
    // enforcement loop still moves it to where it belongs. The user sees the flash
    // this was meant to remove, which is a much smaller failure than an editor that
    // cannot be opened at all.
    deps.report(BUDDY_UNDIRECTED, error);
  }

  return {
    settled: () => handle.settled(),
    enforcing: () => handle.enforcing(),
    dispose() {
      handle.dispose();
      if (live === handle) live = undefined;
    },
  };
}

/**
 * Every event that can change which editors are in which group.
 *
 * Per group as well as per part: `onDidModelChange` is where an open, a close and a
 * drag between groups surface, and it lives on the group rather than on the
 * service - so a group added after start has to be subscribed to as it arrives, or
 * the second column is the one place enforcement quietly stops working.
 */
function watchEditorGroups(
  groupsService: {
    readonly groups: readonly GroupLike[];
    onDidAddGroup(listener: (group: GroupLike) => void): Disposable;
    onDidRemoveGroup(listener: (group: GroupLike) => void): Disposable;
    onDidMoveGroup(listener: () => void): Disposable;
    onDidChangeActiveGroup(listener: () => void): Disposable;
  },
  listener: () => void,
): () => void {
  const perGroup = new Map<GroupLike, Disposable[]>();
  const attach = (group: GroupLike): void => {
    if (perGroup.has(group)) return;
    perGroup.set(group, [group.onDidModelChange(listener), group.onDidActiveEditorChange(listener)]);
  };
  for (const group of groupsService.groups) attach(group);
  const top: Disposable[] = [
    groupsService.onDidAddGroup((group) => {
      attach(group);
      listener();
    }),
    groupsService.onDidRemoveGroup((group) => {
      for (const disposable of perGroup.get(group) ?? []) disposable.dispose();
      perGroup.delete(group);
      listener();
    }),
    groupsService.onDidMoveGroup(listener),
    groupsService.onDidChangeActiveGroup(listener),
  ];
  return () => {
    for (const disposables of perGroup.values()) for (const disposable of disposables) disposable.dispose();
    perGroup.clear();
    for (const disposable of top) disposable.dispose();
  };
}
