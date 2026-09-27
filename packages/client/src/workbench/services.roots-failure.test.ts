/**
 * #750 row 3: a workspace-roots reconcile that fails after the workbench started is *said*, with a
 * retry, instead of reaching only `console.error`. Before the start it stays quiet, because "The
 * editor could not start" already has the card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markWorkbenchStartedForTests, syncWorkspaceRoots, WORKSPACE_ROOTS_FAILED } from "./services.js";
import { clearWorkbenchProblem, resetWorkbenchProblems, workbenchProblems } from "./problems.js";

describe("workspace roots reconcile failures", () => {
  beforeEach(() => {
    resetWorkbenchProblems();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("stays quiet while the workbench has not started", async () => {
    await expect(syncWorkspaceRoots()).resolves.toBe(false);
    expect(workbenchProblems()).toEqual([]);
  });

  it("raises a card with a retry when the reconcile itself fails", async () => {
    markWorkbenchStartedForTests();
    await expect(syncWorkspaceRoots()).resolves.toBe(false);
    const problem = workbenchProblems().find((held) => held.id === WORKSPACE_ROOTS_FAILED);
    expect(problem, JSON.stringify(workbenchProblems())).toBeDefined();
    expect(problem?.detail).not.toBe("");
    expect(typeof problem?.retry).toBe("function");
  });

  /** A failed sync is retried on every store change; a dismissed card must not come straight back. */
  it("reports a repeating failure once per streak", async () => {
    markWorkbenchStartedForTests();
    await syncWorkspaceRoots();
    clearWorkbenchProblem(WORKSPACE_ROOTS_FAILED);
    await syncWorkspaceRoots();
    await syncWorkspaceRoots();
    expect(workbenchProblems()).toEqual([]);
  });
});
