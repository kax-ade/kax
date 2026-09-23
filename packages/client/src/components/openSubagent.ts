/**
 * Open a subagent's tab beside the chat - the workbench half, imported lazily.
 *
 * Lazily for two reasons. A jsdom test of `SubagentStrip` or `PreviewEmpty` must not load the
 * workbench, which is the rule `PreviewEmpty`'s `workbenchOpen` already follows. And the pane module
 * renders `SessionPanel`, which renders `SubagentStrip`, which opens a subagent - so a static import
 * from either surface would close that loop at module load.
 *
 * ## Why the failures are reported here and not by the callers
 *
 * All three surfaces that open a subagent - `SubagentStrip`, `AgentBoard`, `PreviewEmpty` - are
 * click handlers, so they can only discard the promise (`onClick={() => void onOpen(id)}`). That
 * made *every* way this can fail completely silent: the lazy `import()` losing its chunk, the
 * workbench not having started, `openEditor` rejecting. On screen it read as a click that did
 * nothing at all, with no tab, no message, and nothing to report but "it doesn't open".
 *
 * Catching it here fixes all three at once and is the only place that can: a caller which awaited
 * would still have nowhere to put the error.
 *
 * The message names *what did not open*, not which row - so a second failed click replaces the
 * first rather than stacking, whether or not it was the same subagent. Deliberate, and the same
 * wording `AppShell` already uses for this failure: the id is opaque to a reader, and the failures
 * that arrive together arrive together for one reason (a lost chunk, a workbench that never
 * started), so a stack of them would be one fact repeated. The reason itself is never lost - it is
 * the problem's `detail`, and the console line beside it carries the stack.
 */

import { reportWorkbenchProblem } from "../workbench/problems.js";

export async function openSubagent(sessionId: string): Promise<void> {
  try {
    const { openSubagentEditor } = await import("../workbench/subagentPane.js");
    await openSubagentEditor(sessionId);
  } catch (error) {
    reportWorkbenchProblem("Could not open the subagent", error);
  }
}

/** Open a background shell's tab beside the chat, lazily - and loudly - for the same reasons. */
export async function openShell(sessionId: string, taskId: string): Promise<void> {
  try {
    const { openShellEditor } = await import("../workbench/shellPane.js");
    await openShellEditor(sessionId, taskId);
  } catch (error) {
    reportWorkbenchProblem("Could not open the background command", error);
  }
}
