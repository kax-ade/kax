import { describe, expect, it } from "vitest";
import { refNameProblem } from "./refName.js";

/**
 * The client's copy of git's ref-name rules (#1138).
 *
 * These are **measured**, not invented: each accepted name was checked with `git check-ref-format` on
 * git 2.54 and each refused one was rejected by it too, so the table is a transcript of what git does
 * rather than a reading of its documentation. The cases that matter are the ones where a simpler rule
 * would disagree — `release/v1.2.3` is fine and `a..b` is not; `v1.` is refused at the end and `v1.0`
 * is not; a name ending in `.lock` is refused while `locked` is fine.
 */
describe("refNameProblem", () => {
  it("accepts names git accepts", () => {
    for (const ref of ["main", "feat/x", "release/1.2.3", "fix-1113", "v1.0", "a_b", "feature/JIRA-123", "ünïcode"]) {
      expect(refNameProblem(ref), ref).toBeUndefined();
    }
  });

  it("refuses names git refuses", () => {
    const cases: [string, string][] = [
      ["", "refEmpty"],
      ["   ", "refEmpty"],
      ["-x", "refLeadingDash"],
      ["/x", "refSlash"],
      ["x/", "refSlash"],
      ["a//b", "refSlash"],
      ["a..b", "refSyntax"],
      ["a@{b", "refSyntax"],
      ["@", "refSyntax"],
      ["v1.", "refDot"],
      ["v1.lock", "refDot"],
      ["release/.hidden", "refDot"],
      ["release/x.", "refDot"],
      ["release/x.lock", "refDot"],
      ["a b", "refChars"],
      ["a~b", "refChars"],
      ["a^b", "refChars"],
      ["a:b", "refChars"],
      ["a?b", "refChars"],
      ["a*b", "refChars"],
      ["a[b", "refChars"],
      ["a\\b", "refChars"],
      ["a\tb", "refChars"],
    ];
    for (const [ref, expected] of cases) {
      expect(refNameProblem(ref), ref).toBe(`project.worktrees.${expected}`);
    }
  });
});
