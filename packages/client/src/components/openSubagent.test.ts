import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetWorkbenchProblems, workbenchProblems } from "../workbench/problems.js";
import { openShell, openSubagent } from "./openSubagent.js";

/*
 * The panes themselves are never loaded here - they pull the whole workbench in, which is the
 * reason the import is lazy in the first place. What is under test is what happens when that
 * import, or the open behind it, does not work: the three click surfaces can only discard the
 * promise, so unless this module says something the failure is invisible.
 */
vi.mock("../workbench/subagentPane.js", () => ({
  openSubagentEditor: vi.fn((sessionId: string) => Promise.reject(new Error(`no editor part for ${sessionId}`))),
}));
vi.mock("../workbench/shellPane.js", () => ({
  openShellEditor: vi.fn(() => Promise.reject(new Error("no output file"))),
}));

describe("opening a subagent or a shell from a click handler", () => {
  beforeEach(() => {
    resetWorkbenchProblems();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("reports a subagent that would not open instead of resolving silently", async () => {
    await expect(openSubagent("agent-aaa")).resolves.toBeUndefined();

    expect(workbenchProblems().map((problem) => [problem.what, problem.detail])).toEqual([
      ["Could not open the subagent", "no editor part for agent-aaa"],
    ]);
  });

  it("reports a background command that would not open", async () => {
    await expect(openShell("s-parent", "bn0zrmlgx")).resolves.toBeUndefined();

    expect(workbenchProblems().map((problem) => problem.what)).toEqual(["Could not open the background command"]);
  });

  /**
   * Keyed by what did not open rather than by which row, so a second failed click replaces the
   * first - the same subagent or a different one. Both directions asserted, because the second is
   * the deliberate part and the one a reader would otherwise read as an oversight: the newest
   * reason survives, which is the attempt the user just made.
   */
  it("replaces the message rather than stacking it, for a repeat and for another child", async () => {
    await openSubagent("agent-aaa");
    await openSubagent("agent-aaa");
    expect(workbenchProblems()).toHaveLength(1);

    await openSubagent("agent-bbb");

    expect(workbenchProblems().map((problem) => problem.detail)).toEqual(["no editor part for agent-bbb"]);
  });
});
