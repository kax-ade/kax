/**
 * The wire-to-view adapters for the git sections (#1063), tested as a table.
 *
 * The parser underneath (`parseUnifiedDiff`) is `diff/fileEdits.ts`'s and is tested there; what is
 * asserted here is the mapping around it: which status becomes which `FileChangeKind`, that a
 * binary file never reaches the parser, that counts survive, and that a result with no repository is
 * `undefined` rather than an empty repo.
 */

import { describe, expect, it } from "vitest";
import type { VcsDiffResultMsg, VcsSummaryResultMsg } from "@cadre/protocol";
import { changeToFileDiff, commitTarget, diffToFileDiffs, repoSummary, worktreeTarget } from "./gitModel.js";

const repo = {
  repoName: "gear-cadre",
  root: "/repo",
  branch: "main",
  isWorktree: false,
  commits: [
    { sha: "aaaa111122223333444455556666777788889999", shortSha: "aaaa111", subject: "first", author: "A", at: "2026-09-01T00:00:00Z" },
  ],
  changes: [],
};

function summary(over: Partial<VcsSummaryResultMsg> = {}): VcsSummaryResultMsg {
  return { type: "vcs.summary.result", requestId: "r", sessionId: "s", ...over };
}

describe("repoSummary", () => {
  it("carries a repository through unchanged, and drops an absent optional field", () => {
    const view = repoSummary(summary({ repo }))!;
    expect(view.repoName).toBe("gear-cadre");
    expect(view.branch).toBe("main");
    expect(view.isWorktree).toBe(false);
    // Absent on the wire stays absent, rather than becoming `undefined`-valued keys: the card
    // branches on presence for the worktree line and the ahead/behind readout.
    expect("mainRoot" in view).toBe(false);
    expect("upstream" in view).toBe(false);
    expect(view.commits).toHaveLength(1);
  });

  it("is undefined when there is no repository, so the card draws no git sections", () => {
    expect(repoSummary(summary({ notRepo: true }))).toBeUndefined();
    expect(repoSummary(summary({ error: "this machine is not shared with you" }))).toBeUndefined();
  });

  it("carries a worktree's parent, its upstream and its divergence", () => {
    const view = repoSummary(
      summary({ repo: { ...repo, isWorktree: true, mainRoot: "/main", upstream: "origin/main", ahead: 2, behind: 1 } }),
    )!;
    expect(view.isWorktree).toBe(true);
    expect(view.mainRoot).toBe("/main");
    expect([view.ahead, view.behind]).toEqual([2, 1]);
  });

  it("treats a missing truncation flag as not truncated", () => {
    const view = repoSummary(summary({ repo }))!;
    expect(view.commitsTruncated).toBe(false);
    expect(view.changesTruncated).toBe(false);
  });
});

describe("diffToFileDiffs", () => {
  const patch = [
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
  ].join("\n");

  function diff(over: Partial<VcsDiffResultMsg["files"][number]> = {}): VcsDiffResultMsg {
    return {
      type: "vcs.diff.result",
      requestId: "r",
      sessionId: "s",
      target: "worktree:src/app.ts",
      files: [{ path: "src/app.ts", status: "modified", added: 2, removed: 1, patch, ...over }],
    };
  }

  it("parses a unified diff into the same hunks the Review tab draws for an edit", () => {
    const [file] = diffToFileDiffs(diff());
    expect(file!.path).toBe("src/app.ts");
    expect(file!.change).toBe("modified");
    expect(file!.added).toBe(2);
    expect(file!.removed).toBe(1);
    expect(file!.binary).toBe(false);
    // One hunk, positioned, with the shared context line.
    expect(file!.edits[0]!.hunks).toHaveLength(1);
    expect(file!.edits[0]!.hunks[0]!.positioned).toBe(true);
    // The marker is folded into `kind` and stripped from the text, exactly as it is for an `Edit`
    // tool call - which is why the two can share one renderer.
    expect(file!.edits[0]!.hunks[0]!.lines.map((line) => [line.kind, line.text])).toEqual([
      ["context", "const a = 1;"],
      ["del", "const b = 2;"],
      ["add", "const b = 3;"],
      ["add", "const c = 4;"],
    ]);
    // And the numbers are the file's own, from the hunk header.
    expect(file!.edits[0]!.hunks[0]!.lines[0]).toMatchObject({ oldNo: 1, newNo: 1 });
  });

  it("never parses a binary file's patch", () => {
    const [file] = diffToFileDiffs(diff({ binary: true, patch: "Binary files a/x and b/x differ" }));
    expect(file!.binary).toBe(true);
    expect(file!.edits[0]!.hunks).toEqual([]);
  });

  it("maps each wire status onto the viewer's own kinds", () => {
    const kinds = (["modified", "added", "deleted", "renamed", "untracked", "conflicted"] as const).map(
      (status) => diffToFileDiffs(diff({ status }))[0]!.change,
    );
    expect(kinds).toEqual(["modified", "added", "deleted", "renamed", "added", "added"]);
  });

  it("flies the wire status through on the row, so the card can show `untracked` as itself", () => {
    const [file] = diffToFileDiffs(diff({ status: "untracked", added: undefined, removed: undefined }));
    expect(file!.added).toBe(0);
    expect(file!.removed).toBe(0);
  });
});

describe("changeToFileDiff", () => {
  it("builds a row from the summary alone, so counts show before any patch arrives", () => {
    const file = changeToFileDiff({ path: "a/b.ts", status: "modified", added: 3, removed: 4 });
    expect(file.path).toBe("a/b.ts");
    expect([file.added, file.removed]).toEqual([3, 4]);
    // No patch: the edits are the row's identity, not its contents.
    expect(file.edits[0]!.hunks).toEqual([]);
  });

  it("has no counts for a file git reported without them", () => {
    const file = changeToFileDiff({ path: "a/new.png", status: "untracked", binary: true });
    expect(file.binary).toBe(true);
    expect([file.added, file.removed]).toEqual([0, 0]);
  });
});

describe("targets", () => {
  it("spells the two prefixes the daemon parses", () => {
    expect(worktreeTarget("src/a b.ts")).toBe("worktree:src/a b.ts");
    expect(commitTarget("aaaa111")).toBe("commit:aaaa111");
  });
});
