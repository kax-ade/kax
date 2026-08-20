import { draftPaneId } from "./draftPane.js";
import { reportWorkbenchProblem } from "./problems.js";

/**
 * Put a machine's draft chat on screen, in the editor area.
 *
 * `openSessionEditor` under a synthetic id (see {@link draftPaneId}), so a draft tab de-duplicates,
 * persists across a reload and reopens with Ctrl+Shift+T exactly as a session tab does. Opening the
 * same machine's draft twice **focuses** the tab that is already there rather than adding a second,
 * which is what makes `+` a "create or focus" and not a reset (design 2026-08-21 §2 D5).
 *
 * ## Why the import is dynamic
 *
 * `panes.tsx` reaches into `@codingame/monaco-vscode-api` at module load. The `+` lives in the chat
 * list, which is rendered by several jsdom unit suites (`sidebar-panes.test.tsx` among them) that have
 * no business loading the workbench - so a static import here would drag VS Code into the sidebar's
 * tests and into every module that imports the sidebar. Deferring it to the click keeps the sidebar a
 * plain React tree, and costs one already-resolved module lookup on a path a human is driving.
 *
 * Rejections are reported rather than swallowed, for the reason `AppShell` reports the same class of
 * failure: the reader pressed `+`, no tab appeared, and nothing else on screen would say why.
 */
export async function openDraftPane(machineId: string): Promise<void> {
  try {
    const { openSessionEditor } = await import("./panes.js");
    await openSessionEditor(draftPaneId(machineId));
  } catch (error) {
    reportWorkbenchProblem("Could not open the new chat", error);
  }
}
