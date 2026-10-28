import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { MenuId as MenuIdType, MenuRegistry as MenuRegistryType } from "@codingame/monaco-vscode-api/vscode/vs/platform/actions/common/actions";
import type { CommandsRegistry as CommandsRegistryType } from "@codingame/monaco-vscode-api/vscode/vs/platform/commands/common/commands";
import type {
  ContextKeyExpr as ContextKeyExprType,
  ContextKeyValue,
  IContextKey,
} from "@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey";
import type { IContextKeyService } from "@codingame/monaco-vscode-api/vscode/vs/platform/contextkey/common/contextkey.service";
import { sessionRefFromResource, sessionResource } from "./panes.js";

/**
 * **One "…" in the buddy-mode title strip, not two.**
 *
 * Buddy mode hoists a session's header into its editor group's title strip (`titleBarSlot` in
 * `panes.tsx`), just left of the group's own toolbar: Split Editor, then VS Code's "More Actions…".
 * The header carried a "…" of its own, so the strip read "… Split …" -- two menus with the same name
 * a button apart, and the conversation's verbs on the wrong side of Split Editor (owner, 2026-10-28).
 *
 * So while the header is hoisted, its menu items are contributed to the group's menu instead
 * ({@link installSessionTitleMenu}), above VS Code's own groups, and the header draws no "…". The
 * items are a fixed set -- {@link SessionMenuItemId} -- because a workbench menu is declared up front;
 * which of them a given session offers is a context key per item, holding the resources that offer it,
 * and each item's `when` asks whether the group's own `resource` is among them. Per group, so a split
 * holding two conversations shows each one's verbs in its own strip.
 *
 * The header *publishes* what it offers ({@link useTitleBarMenu}) rather than this module reading the
 * store, because what the menu holds depends on the header's own measured width (the worktree actions
 * fold into it only on a narrow row) and on its props (whether there is a tab to close).
 */
export type SessionMenuItemId = "merge" | "discard" | "open-review" | "branch" | "close";
export type SessionMenuRuns = Partial<Record<SessionMenuItemId, () => void>>;

/** The ids in menu order. Groups and orders below follow this. */
const ITEMS: readonly SessionMenuItemId[] = ["merge", "discard", "open-review", "branch", "close"];

/** Per session resource, every hoisted header's offer, newest last -- the newest one answers. */
const published = new Map<string, SessionMenuRuns[]>();
const onPublished = new Set<() => void>();

let installed = false;
const onInstalled = new Set<() => void>();
function setInstalled(next: boolean): void {
  installed = next;
  for (const listener of [...onInstalled]) listener();
}

/** Offer `runs` for `sessionId` in its group's menu. Returns the withdrawal. */
export function publishSessionMenu(sessionId: string, runs: SessionMenuRuns): () => void {
  const key = sessionResource({ sessionId }).toString();
  const offers = published.get(key) ?? [];
  offers.push(runs);
  published.set(key, offers);
  for (const listener of [...onPublished]) listener();
  return () => {
    const list = published.get(key);
    const at = list?.indexOf(runs) ?? -1;
    if (list === undefined || at < 0) return;
    list.splice(at, 1);
    if (list.length === 0) published.delete(key);
    for (const listener of [...onPublished]) listener();
  };
}

/** The run for `id` in the session `resource` names, if its header offers one. */
export function runFor(resource: unknown, id: SessionMenuItemId): (() => void) | undefined {
  if (resource === null || typeof resource !== "object" || !("scheme" in resource)) return undefined;
  const ref = sessionRefFromResource(resource as Parameters<typeof sessionRefFromResource>[0]);
  if (ref === undefined) return undefined;
  return published.get(sessionResource(ref).toString())?.at(-1)?.[id];
}

/** The context key holding which session resources offer `id`. */
export function sessionMenuKey(id: SessionMenuItemId): string {
  return `cadre.sessionMenu.${id}`;
}
/** The command `id`'s menu item runs. */
export function sessionMenuCommand(id: SessionMenuItemId): string {
  return `cadre.sessionMenu.${id}`;
}

/** Which resources offer each item, as the object a `resource in <key>` clause reads. */
function offered(): Record<SessionMenuItemId, Record<string, true>> {
  const by = Object.fromEntries(ITEMS.map((id) => [id, {}])) as Record<SessionMenuItemId, Record<string, true>>;
  for (const [resource, offers] of published) {
    const runs = offers.at(-1);
    if (runs === undefined) continue;
    for (const id of ITEMS) if (runs[id] !== undefined) by[id][resource] = true;
  }
  return by;
}

interface Disposable { dispose(): void }
/** The slices of the workbench this needs, handed in by `attachBuddyLayout`, which already has them. */
export interface SessionTitleMenuDeps {
  MenuRegistry: typeof MenuRegistryType;
  EditorTitle: typeof MenuIdType.EditorTitle;
  CommandsRegistry: typeof CommandsRegistryType;
  ContextKeyExpr: typeof ContextKeyExprType;
  contextKeys: IContextKeyService;
  /** The session editor's type id, for the `activeEditor` clause. */
  sessionEditorTypeId: string;
  /** Menu titles, by item. */
  titles: Record<SessionMenuItemId, string>;
}

/**
 * Contribute the session's items to the editor group's "More Actions…" menu, for buddy mode.
 *
 * `0_`-prefixed groups, so they sort above every group VS Code puts there (`1_` onwards): the
 * conversation's verbs come first, as they did in the header's own menu, with the same separators --
 * the worktree verbs, then Branch from here, then Close.
 */
export function installSessionTitleMenu(deps: SessionTitleMenuDeps): Disposable {
  /*
    **Counted**, because the registrations are global and their ids fixed: a second buddy layout
    attaching before the first has stopped (a workbench restarted in one page) would otherwise add a
    second copy of every item, and the first one's disposal would then take the keys and the
    installed flag away from the one still running.
  */
  installs += 1;
  if (installs === 1) teardown = register(deps);
  let released = false;
  return {
    dispose() {
      if (released) return;
      released = true;
      installs -= 1;
      if (installs === 0) {
        teardown?.();
        teardown = undefined;
      }
    },
  };
}
let installs = 0;
let teardown: (() => void) | undefined;

function register(deps: SessionTitleMenuDeps): () => void {
  const { MenuRegistry, EditorTitle, CommandsRegistry, ContextKeyExpr, contextKeys } = deps;
  /*
    Object-valued keys. `ContextKeyValue` does not admit an object, but an `in` clause is written to
    read one -- `ContextKeyInExpr` looks the item up with `hasOwnProperty` -- and VS Code's own
    `setContext` callers pass them the same way.
  */
  const keys = Object.fromEntries(
    ITEMS.map((id) => [id, contextKeys.createKey(sessionMenuKey(id), {} as unknown as ContextKeyValue)]),
  ) as Record<SessionMenuItemId, IContextKey<ContextKeyValue>>;
  const sync = (): void => {
    const by = offered();
    for (const id of ITEMS) keys[id].set(by[id] as unknown as ContextKeyValue);
  };
  sync();
  onPublished.add(sync);

  const group = (id: SessionMenuItemId): string =>
    id === "branch" ? "0_cadre_2_branch" : id === "close" ? "0_cadre_3_close" : "0_cadre_1_worktree";
  const entries: Disposable[] = ITEMS.flatMap((id, order) => [
    // The menu hands the command its group's resource -- which session, when two are split.
    CommandsRegistry.registerCommand(sessionMenuCommand(id), (_accessor, resource: unknown) => runFor(resource, id)?.()),
    MenuRegistry.appendMenuItem(EditorTitle, {
      group: group(id),
      order,
      command: { id: sessionMenuCommand(id), title: deps.titles[id] },
      when: ContextKeyExpr.and(
        ContextKeyExpr.equals("activeEditor", deps.sessionEditorTypeId),
        ContextKeyExpr.in("resource", sessionMenuKey(id)),
      ),
    }),
  ]);
  setInstalled(true);
  return () => {
    onPublished.delete(sync);
    for (const entry of entries.splice(0)) entry.dispose();
    for (const id of ITEMS) keys[id].reset();
    setInstalled(false);
  };
}

/**
 * Offer a hoisted header's menu items to its group's menu. Returns whether that menu is there to take
 * them, which is when the header must not draw a "…" of its own.
 *
 * `runs` is `undefined` while the header is not hoisted, and nothing is published. The thunks are
 * re-published only when *which* items are offered changes, and call the latest closures through a
 * ref, so a re-render does not churn the workbench's context keys.
 *
 * Published in a **layout** effect, before the paint that drops the header's own "…": a passive one
 * left a frame in which a narrow row had folded its worktree actions away and the group menu did not
 * have them yet. Raised by an independent review.
 */
export function useTitleBarMenu(sessionId: string, runs: SessionMenuRuns | undefined): boolean {
  const live = useSyncExternalStore(subscribeInstalled, readInstalled, readInstalled);
  const latest = useRef(runs);
  useLayoutEffect(() => { latest.current = runs; });
  const shape = runs === undefined ? undefined : ITEMS.filter((id) => runs[id] !== undefined).join(",");
  useLayoutEffect(() => {
    if (shape === undefined || !live) return undefined;
    const ids = shape === "" ? [] : (shape.split(",") as SessionMenuItemId[]);
    return publishSessionMenu(
      sessionId,
      Object.fromEntries(ids.map((id) => [id, () => latest.current?.[id]?.()])),
    );
  }, [sessionId, shape, live]);
  return live && runs !== undefined;
}
function subscribeInstalled(listener: () => void): () => void {
  onInstalled.add(listener);
  return () => onInstalled.delete(listener);
}
function readInstalled(): boolean {
  return installed;
}
