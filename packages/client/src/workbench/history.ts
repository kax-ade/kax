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
 * Reopen the most recently closed editor. Supplied by `IHistoryService`; the dock
 * had no equivalent. For a **session** tab this reconstructs the input from the
 * editor's untyped form - and `SessionEditorInput` has no resource, so a closed
 * session tab is not reopenable this way. Listed as a gap rather than hidden:
 * the session is still one click away in the chat list, which is where a user
 * would look for it.
 */
export async function reopenLastClosedEditor(): Promise<void> {
  await (await historyService())?.reopenLastClosedEditor();
}
