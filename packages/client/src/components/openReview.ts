/**
 * Open a session's Review tab at a scope and, optionally, a file - the workbench half imported lazily,
 * and a failure reported rather than swallowed, for the reasons `openSubagent.ts` gives.
 */

import { setReviewTarget, type ReviewScope } from "../diff/reviewTarget.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";

export async function openReview(sessionId: string, scope: ReviewScope, path?: string): Promise<void> {
  // Before the tab opens, so its first render is already the requested slice.
  setReviewTarget(sessionId, path === undefined ? { scope } : { scope, path });
  try {
    const { openReviewEditor } = await import("../workbench/reviewPane.js");
    await openReviewEditor(sessionId);
  } catch (error) {
    reportWorkbenchProblem("Could not open the review", error);
  }
}
