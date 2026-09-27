/**
 * Close the chat on screen, the workbench half, imported lazily (#975).
 *
 * **A view, never the conversation.** This closes the session's editor tab and nothing else: the
 * agent keeps running, the row stays in the sidebar, and clicking it reopens the chat. What takes the
 * selection away with the tab is `AppShell`'s close listener, which is also what makes the
 * workbench's own tab close button and this route agree - after it the editor area shows the next
 * open tab, or the workspace's start page when there is none.
 *
 * Lazily for the reason `openSubagent.ts` gives: `useKeybindings` runs in jsdom tests that must not
 * load the workbench, and the pane module renders the header that would otherwise import it.
 */

import { reportWorkbenchProblem } from "../workbench/problems.js";

/**
 * Close the active editor's chat, if the active editor is a chat. Resolves `false` when it was not,
 * so the shortcut can leave a file tab (or nothing at all) to whoever else owns the chord.
 */
export async function closeActiveSessionView(): Promise<boolean> {
  try {
    const { activeSessionEditorId, closeSessionEditor } = await import("../workbench/panes.js");
    const sessionId = await activeSessionEditorId();
    if (sessionId === undefined) return false;
    await closeSessionEditor(sessionId);
    return true;
  } catch (error) {
    reportWorkbenchProblem("Could not close the chat", error);
    return false;
  }
}
