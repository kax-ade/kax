/**
 * Back/forward navigation, over `IHistoryService`.
 *
 * This replaces `DockController`'s own cursor over a list of panel ids. The
 * semantics are **not** identical and the difference is user-visible: ours was
 * panel-granular (back = "the previously focused tab"), VS Code's is
 * *position*-granular (back = "the previous cursor position", which may be in the
 * same file). That was accepted at the cutover because a hand-rolled history over
 * the editor service would have to re-derive what `IHistoryService` already
 * tracks - including editors opened by VS Code itself, which our controller never
 * saw.
 *
 * Gated on `isWorkbenchStarted()` so a jsdom test can call these freely.
 */

import { isWorkbenchStarted } from "./host.js";

interface HistoryServiceLike {
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  reopenLastClosedEditor(): Promise<void>;
}

async function historyService(): Promise<HistoryServiceLike | undefined> {
  if (!isWorkbenchStarted()) return undefined;
  const { getService, IHistoryService } = await import("@codingame/monaco-vscode-api");
  return (await getService(IHistoryService)) as unknown as HistoryServiceLike;
}

export async function navigateBack(): Promise<void> {
  await (await historyService())?.goBack();
}

export async function navigateForward(): Promise<void> {
  await (await historyService())?.goForward();
}

/**
 * Reopen the most recently closed editor (Ctrl+Shift+T). Supplied by
 * `IHistoryService`; the dock had no equivalent.
 *
 * It reconstructs an editor from its **untyped** form, which is why session tabs
 * needed a resource before this worked on them at all: `SimpleEditorInput.toUntyped()`
 * returns `undefined` without one, so the history service never even records the
 * close. `panes.tsx` gives them a `cadre-session:` identity URI and registers an
 * exclusive editor resolver for that scheme, so a closed session tab comes back
 * as a session rather than as an unreadable text editor.
 */
export async function reopenLastClosedEditor(): Promise<void> {
  await (await historyService())?.reopenLastClosedEditor();
}
