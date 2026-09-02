import { reportWorkbenchProblem } from "./problems.js";

/**
 * Put the MCP column on screen, in the right group, or focus it if it is already there.
 *
 * The import is dynamic for the reason `openDraft.ts` gives: `mcpPane.tsx` reaches into the
 * workbench at module load, and the strip that calls this is rendered by jsdom suites that have no
 * business loading VS Code. Rejections are reported rather than swallowed — the reader clicked, no
 * column appeared, and nothing else on screen would say why.
 */
export async function openMcpPane(): Promise<void> {
  try {
    const { registerMcpPane } = await import("./mcpPane.js");
    await (await registerMcpPane()).open();
  } catch (error) {
    reportWorkbenchProblem("Could not open the MCP servers", error);
  }
}
