/**
 * Open a subagent's tab beside the chat - the workbench half, imported lazily.
 *
 * Lazily for two reasons. A jsdom test of `SubagentStrip` or `PreviewEmpty` must not load the
 * workbench, which is the rule `PreviewEmpty`'s `workbenchOpen` already follows. And the pane module
 * renders `SessionPanel`, which renders `SubagentStrip`, which opens a subagent - so a static import
 * from either surface would close that loop at module load.
 */
export async function openSubagent(sessionId: string): Promise<void> {
  const { openSubagentEditor } = await import("../workbench/subagentPane.js");
  await openSubagentEditor(sessionId);
}

/** Open a background shell's tab beside the chat, lazily for the same two reasons. */
export async function openShell(sessionId: string, taskId: string): Promise<void> {
  const { openShellEditor } = await import("../workbench/shellPane.js");
  await openShellEditor(sessionId, taskId);
}
