import { describe, expect, it } from "vitest";
import { aggregateEdits, editsOfToolCall } from "./fileEdits.js";

function edit(diff: string) {
  return editsOfToolCall(crypto.randomUUID(), "fileChange", undefined, {
    changes: [{ path: "/repo/file", kind: { type: "update" }, diff }],
  })[0]!;
}

describe("net turn counts", () => {
  it("composes follow-up edits in shifted coordinates but retains each tool diff", () => {
    const edits = [
      edit("@@ -2,2 +2,3 @@\n first\n-old\n+interim\n+new\n@@ -6 +7 @@\n-a\n+b\n"),
      edit("@@ -3,2 +3 @@\n-interim\n-new\n+final\n@@ -7 +6 @@\n-b\n+a\n"),
    ];
    expect(aggregateEdits(edits)[0]).toMatchObject({ added: 1, removed: 1, edits });
  });

  it("nets an insertion removed by a later edit without counting it as an original line", () => {
    const edits = [
      edit("@@ -0,0 +1 @@\n+transient\n"),
      edit("@@ -1 +0,0 @@\n-transient\n"),
    ];
    expect(aggregateEdits(edits)[0]).toMatchObject({ added: 0, removed: 0 });
  });

  it("anchors a nonzero empty old range after the previous line", () => {
    const edits = [
      edit("@@ -1,0 +2 @@\n+transient\n"),
      edit("@@ -1,2 +1 @@\n first\n-transient\n"),
    ];
    expect(aggregateEdits(edits)[0]).toMatchObject({ added: 0, removed: 0 });
  });

  it("falls back when subsequent edits don't describe the same file state", () => {
    const edits = [edit("@@ -1 +1 @@\n-a\n+b\n"), edit("@@ -1 +1 @@\n-x\n+y\n")];
    expect(aggregateEdits(edits)[0]).toMatchObject({ added: 2, removed: 2 });
  });
});
