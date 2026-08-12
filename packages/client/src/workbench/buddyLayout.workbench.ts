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
  createBuddyLayout,
  type BuddyEditor,
  type BuddyLayoutHandle,
  type BuddyMemoryStore,
  type BuddySnapshot,
  type BuddySwapReport,
  type BuddyWorkbench,
} from "./buddyLayout.js";
import { isWorkbenchStarted } from "./host.js";
import { sessionRefFromResource } from "./panes.js";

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
  const { getService, IEditorGroupsService, IEditorService, IFileService, GroupDirection, GroupsOrder } =
    await import("@codingame/monaco-vscode-api");
  const { URI: Uri } = await import("@codingame/monaco-vscode-api/vscode/vs/base/common/uri");
  const groupsService = await getService(IEditorGroupsService);
  const editorService = await getService(IEditorService);
  const fileService = await getService(IFileService);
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

  function orderedGroups(): GroupLike[] {
    return groupsService.getGroups(GroupsOrder.GRID_APPEARANCE) as unknown as GroupLike[];
  }

  function describe(editor: EditorLike, group: GroupLike, index: number): BuddyEditor {
    const resource = editor.resource?.toString();
    const key = `${group.id}::${index}::${resource ?? editor.typeId ?? "editor"}`;
    byKey.set(key, { group, editor });
    const sessionId = editor.resource ? sessionRefFromResource(editor.resource)?.sessionId : undefined;
    const dirty = editor.isDirty?.() === true ? { dirty: true as const } : {};
    // A session editor's resource is identity, never storage (see `panes.tsx`), so it
    // is deliberately not carried into the memory: I4 remembers references, and a
    // `cadre-session:` URI handed to `openReference` would have nothing to read.
    if (sessionId !== undefined) return { key, sessionId, ...dirty };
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
      groupsService.addGroup(first as never, GroupDirection.RIGHT);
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

  live?.dispose();
  const handle = createBuddyLayout({
    workbench,
    memory: deps.memory,
    activeSessionId: deps.activeSessionId,
    watchActiveSession: deps.watchActiveSession,
    report: deps.report,
    ...(deps.onSwap ? { onSwap: deps.onSwap } : {}),
  });
  live = handle;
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
