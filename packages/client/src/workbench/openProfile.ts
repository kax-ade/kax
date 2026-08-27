import { reportWorkbenchProblem } from "./problems.js";

/**
 * Put somebody's profile on screen, beside the chat.
 *
 * ## Why the import is dynamic
 *
 * The same rule `openDraft.ts` states, and it bites harder here. `profilePane.tsx` reaches into
 * `@codingame/monaco-vscode-api` at module load; this function is called from a **mention inside a
 * chat bubble**, which is rendered by several jsdom unit suites that have no business loading a
 * workbench. A static import would drag VS Code into every one of them, and into every module that
 * imports the transcript. Deferring it to the click costs one already-resolved module lookup on a
 * path a human is driving.
 *
 * No group is chosen and none can be: buddy mode's I2 routes a non-session editor into the right
 * column on its own. See `profilePane.tsx`.
 *
 * Failures are **reported rather than swallowed**, unlike `closeDraftPane`'s. The reader clicked a
 * name and expected a tab; if none appears, nothing else on screen would say why.
 */
export async function openProfilePane(userId: string, name?: string): Promise<void> {
  try {
    const { registerProfilePane } = await import("./profilePane.js");
    const api = await registerProfilePane();
    await api.open(userId, name);
  } catch (error) {
    reportWorkbenchProblem("Could not open the profile", error);
  }
}
