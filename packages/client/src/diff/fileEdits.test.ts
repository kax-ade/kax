import type { SessionEventMsg } from "@cadre/protocol";
import { describe, expect, it } from "vitest";
import { aggregateEdits, displayPath, parseApplyPatch, parseUnifiedDiff, sessionEdits, type ToolFileEdit } from "./fileEdits.js";

let seq = 0;
const ev = (kind: string, data: unknown): SessionEventMsg =>
  ({ type: "session.event", sessionId: "s1", seq: seq++, ts: "2026-09-28T00:00:00.000Z", event: { kind, data } }) as SessionEventMsg;
const call = (toolCallId: string, name: string, input: unknown) => ev("tool_call", { toolCallId, name, input });
const ok = (toolCallId: string, extra: Record<string, unknown> = {}) => ev("tool_result", { toolCallId, output: "ok", isError: false, ...extra });
const prompt = (text: string) => ev("user_message", { text });

describe("sessionEdits: Claude", () => {
  it("merges several edits of one file in a turn and sums their counts", () => {
    const { turns } = sessionEdits([
      prompt("fix it"),
      call("e1", "Edit", { file_path: "/p/a.ts", old_string: "a\nb", new_string: "a\nB" }),
      ok("e1"),
      call("e2", "MultiEdit", { file_path: "/p/a.ts", edits: [{ old_string: "x", new_string: "y\nz" }, { old_string: "q", new_string: "" }] }),
      ok("e2"),
      call("e3", "Edit", { file_path: "/p/b.ts", old_string: "1", new_string: "2" }),
      ok("e3"),
    ]);
    expect(turns).toHaveLength(1);
    const [turn] = turns;
    expect(turn!.key).toBe("e1");
    expect(turn!.number).toBe(1);
    expect(turn!.prompt).toBe("fix it");
    expect(turn!.files.map((f) => [f.path, f.change, f.added, f.removed, f.edits.length])).toEqual([
      ["/p/a.ts", "modified", 3, 3, 2],
      ["/p/b.ts", "modified", 1, 1, 1],
    ]);
    expect({ added: turn!.added, removed: turn!.removed }).toEqual({ added: 4, removed: 4 });
    // Strings alone do not say where in the file the edit landed.
    expect(turn!.files[0]!.edits[0]!.hunks[0]!.positioned).toBe(false);
    expect(turn!.files[0]!.edits[0]!.hunks[0]!.lines.every((l) => l.oldNo === undefined && l.newNo === undefined)).toBe(true);
  });

  it("prefers the structured patch the adapter forwards, with the file's own line numbers", () => {
    const { byToolCall } = sessionEdits([
      call("e1", "Edit", { file_path: "/p/a.ts", old_string: "a", new_string: "b" }),
      ok("e1", { patch: [{ oldStart: 40, oldLines: 3, newStart: 40, newLines: 3, lines: [" k", "-a", "+b", " k", "\\ No newline at end of file"] }] }),
    ]);
    const [edit] = byToolCall.get("e1")!;
    expect(edit!.hunks[0]!.positioned).toBe(true);
    expect(edit!.hunks[0]!.lines).toEqual([
      { kind: "context", text: "k", oldNo: 40, newNo: 40 },
      { kind: "del", text: "a", oldNo: 41 },
      { kind: "add", text: "b", newNo: 41 },
      { kind: "context", text: "k", oldNo: 42, newNo: 42 },
    ]);
  });

  it("reads a Write of a new file as added, and skips a binary one's lines", () => {
    const { turns } = sessionEdits([
      prompt("go"),
      call("w1", "Write", { file_path: "/p/new.ts", content: "one\ntwo\n" }),
      ev("tool_result", { toolCallId: "w1", output: "File created successfully at: /p/new.ts", isError: false }),
      call("w2", "Write", { file_path: "/p/logo.png", content: "\u0089PNG\u0000\u0000" }),
      ok("w2"),
    ]);
    const [text, binary] = turns[0]!.files;
    expect([text!.change, text!.added, text!.removed]).toEqual(["added", 2, 0]);
    expect([binary!.binary, binary!.added, binary!.removed, binary!.edits[0]!.hunks]).toEqual([true, 0, 0, []]);
  });

  it("does not invent counts for a Write that rewrote a file whose earlier contents were not reported", () => {
    const { turns } = sessionEdits([
      prompt("go"),
      call("w1", "Write", { file_path: "/p/a.ts", content: "one\ntwo\n" }),
      ev("tool_result", { toolCallId: "w1", output: "The file /p/a.ts has been updated successfully.", isError: false }),
    ]);
    const [file] = turns[0]!.files;
    expect([file!.change, file!.rewritten, file!.added, file!.removed]).toEqual(["modified", true, 0, 0]);
    expect(file!.edits[0]!.hunks[0]!.lines.map((l) => l.kind)).toEqual(["context", "context"]);
  });

  it("leaves failed and unanswered calls out of the turn, but keeps them for their own tool row", () => {
    const { turns, byToolCall } = sessionEdits([
      prompt("go"),
      call("e1", "Edit", { file_path: "/p/a.ts", old_string: "a", new_string: "b" }),
      ev("tool_result", { toolCallId: "e1", output: "denied", isError: true }),
      call("e2", "Edit", { file_path: "/p/b.ts", old_string: "a", new_string: "b" }),
    ]);
    expect(turns).toEqual([]);
    expect(byToolCall.get("e1")![0]!.status).toBe("failed");
    expect(byToolCall.get("e2")![0]!.status).toBe("pending");
  });

  it("groups by the prompt that opened each turn and ignores tools that are not edits", () => {
    const { turns } = sessionEdits([
      prompt("one"),
      call("r1", "Read", { file_path: "/p/a.ts" }),
      ok("r1"),
      prompt("two"),
      call("e1", "Edit", { file_path: "/p/a.ts", old_string: "a", new_string: "b" }),
      ok("e1"),
      prompt("three"),
      call("e2", "Edit", { file_path: "/p/a.ts", old_string: "b", new_string: "c" }),
      ok("e2"),
    ]);
    expect(turns.map((t) => [t.number, t.prompt, t.key])).toEqual([
      [2, "two", "e1"],
      [3, "three", "e2"],
    ]);
  });
});

describe("sessionEdits: Codex", () => {
  const patch = [
    "*** Begin Patch",
    "*** Add File: src/new.rs",
    "+fn main() {}",
    "+",
    "*** Delete File: src/old.rs",
    "*** Update File: src/lib.rs",
    "*** Move to: src/core.rs",
    "@@ fn run()",
    " keep",
    "-gone",
    "+came",
    "@@",
    "-x",
    "*** End of File",
    "*** End Patch",
  ].join("\n");

  it("parses an apply_patch envelope into added, deleted and renamed files", () => {
    const files = parseApplyPatch(patch);
    expect(files.map((f) => [f.path, f.oldPath, f.change, f.stats.added, f.stats.removed, f.hunks.length])).toEqual([
      ["src/new.rs", undefined, "added", 2, 0, 1],
      ["src/old.rs", undefined, "deleted", 0, 0, 0],
      ["src/core.rs", "src/lib.rs", "renamed", 1, 2, 2],
    ]);
  });

  it("reads the rollout's apply_patch call", () => {
    const { turns } = sessionEdits([prompt("go"), call("c1", "apply_patch", { input: patch }), ok("c1")]);
    expect(turns[0]!.files.map((f) => f.path)).toEqual(["src/new.rs", "src/old.rs", "src/core.rs"]);
  });

  it("reads the app-server's fileChange, preferring the changes the completed item applied", () => {
    const proposed = [{ path: "/p/a.rs", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" }];
    const applied = [
      { path: "/p/a.rs", kind: { type: "update", move_path: "/p/b.rs" }, diff: "@@ -10,2 +10,2 @@\n ctx\n-a\n+c\n" },
      { path: "/p/n.rs", kind: { type: "add" }, diff: "x\ny\n" },
      { path: "/p/d.rs", kind: { type: "delete" }, diff: "z\n" },
      { path: "/p/i.png", kind: { type: "update" }, diff: "Binary files a/i.png and b/i.png differ\n" },
    ];
    const { turns } = sessionEdits([
      prompt("go"),
      call("f1", "fileChange", { changes: proposed }),
      ev("tool_result", { toolCallId: "f1", output: "completed", isError: false, changes: applied }),
    ]);
    expect(turns[0]!.files.map((f) => [f.path, f.oldPath, f.change, f.binary, f.added, f.removed])).toEqual([
      ["/p/b.rs", "/p/a.rs", "renamed", false, 1, 1],
      ["/p/n.rs", undefined, "added", false, 2, 0],
      ["/p/d.rs", undefined, "deleted", false, 0, 1],
      ["/p/i.png", undefined, "modified", true, 0, 0],
    ]);
    expect(turns[0]!.files[0]!.edits[0]!.hunks[0]!.lines[0]).toEqual({ kind: "context", text: "ctx", oldNo: 10, newNo: 10 });
  });

  it("reads Antigravity edit_file (single and multi-edit) and write_file (create and append)", () => {
    const { turns } = sessionEdits([
      prompt("fix agy"),
      call("a1", "edit_file", { Path: "/repo/a.ts", Target: "const x = 1;", Replacement: "const x = 2;" }),
      ok("a1", { output: "Made 1 replacement in /repo/a.ts starting at line 42 (+1/-1 lines)." }),
      call("a2", "edit_file", {
        Path: "/repo/b.ts",
        Edits: [
          { Target: "old1", Replacement: "new1" },
          { Target: "old2", Replacement: "new2\nextra" },
        ],
      }),
      ok("a2", { output: "Applied 2 edits (2 replacements) in /repo/b.ts (+3/-2 lines)." }),
      call("a3", "write_file", { Path: "/repo/c.ts", Content: "line1\nline2", Overwrite: true }),
      ok("a3", { output: "Created file." }),
      call("a4", "write_file", { Path: "/repo/d.log", Content: "appended\n", Append: true }),
      ok("a4", { output: "Created file." }),
      call("a5", "replace_file_content", { TargetFile: "/repo/e.ts", StartLine: 15, TargetContent: "old", ReplacementContent: "new" }),
      ok("a5", { output: "ok" }),
      call("a6", "multi_replace_file_content", {
        TargetFile: "/repo/f.ts",
        ReplacementChunks: [{ StartLine: 30, TargetContent: "x", ReplacementContent: "y\nz" }],
      }),
      ok("a6", { output: "ok" }),
      call("a7", "write_to_file", { TargetFile: "/repo/g.ts", CodeContent: "export const g = 1;\n" }),
      ok("a7", { output: "Created file." }),
      call("a8", "edit_file", { Path: "/repo/h.ts", Target: "dup", Replacement: "rep" }),
      ok("a8", { output: "Made 2 replacements in /repo/h.ts starting at line 5 (+2/-2 lines)." }),
    ]);
    expect(turns[0]!.files.map((f) => [f.path, f.change, f.added, f.removed])).toEqual([
      ["/repo/a.ts", "modified", 1, 1],
      ["/repo/b.ts", "modified", 3, 2],
      ["/repo/c.ts", "added", 2, 0],
      ["/repo/d.log", "modified", 1, 0],
      ["/repo/e.ts", "modified", 1, 1],
      ["/repo/f.ts", "modified", 2, 1],
      ["/repo/g.ts", "added", 1, 0],
      ["/repo/h.ts", "modified", 1, 1],
    ]);
    // Single edit_file replacement with "starting at line N" and StartLine inputs produce real line numbers.
    const aHunk = turns[0]!.files[0]!.edits[0]!.hunks[0]!;
    expect(aHunk.positioned).toBe(true);
    expect(aHunk.oldStart).toBe(42);
    expect(aHunk.lines).toEqual([
      { kind: "del", text: "const x = 1;", oldNo: 42 },
      { kind: "add", text: "const x = 2;", newNo: 42 },
    ]);
    expect(turns[0]!.files[1]!.edits[0]!.hunks[0]!.positioned).toBe(false);
    expect(turns[0]!.files[4]!.edits[0]!.hunks[0]!.lines[0]).toEqual({ kind: "del", text: "old", oldNo: 15 });
    expect(turns[0]!.files[5]!.edits[0]!.hunks[0]!.lines[1]).toEqual({ kind: "add", text: "y", newNo: 30 });
    // Multi-occurrence replacement does not falsely position the single diff hunk.
    expect(turns[0]!.files[7]!.edits[0]!.hunks[0]!.positioned).toBe(false);
  });
});

describe("aggregateEdits", () => {
  const edit = (path: string, change: ToolFileEdit["change"], oldPath?: string): ToolFileEdit => ({
    toolCallId: `${path}-${change}`,
    toolName: "apply_patch",
    path,
    ...(oldPath ? { oldPath } : {}),
    change,
    binary: false,
    hunks: [],
    stats: { added: 1, removed: 1 },
    status: "applied",
  });

  it("follows a rename, so later edits land on the same file", () => {
    const files = aggregateEdits([edit("a", "modified"), edit("b", "renamed", "a"), edit("b", "modified")]);
    expect(files.map((f) => [f.path, f.oldPath, f.change, f.edits.length, f.added])).toEqual([["b", "a", "renamed", 3, 3]]);
  });

  it("keeps two files apart when a turn swaps their names through a temporary one", () => {
    const turn = [edit("tmp", "renamed", "a"), edit("a", "renamed", "b"), edit("b", "renamed", "tmp")];
    const files = aggregateEdits(turn);
    expect(files.map((f) => [f.path, f.oldPath])).toEqual([
      ["a", "b"],
      ["b", "a"],
    ]);
  });

  it("drops a file created and deleted inside the run, and keeps created-then-edited as added", () => {
    expect(aggregateEdits([edit("t", "added"), edit("t", "deleted")])).toEqual([]);
    expect(aggregateEdits([edit("t", "added"), edit("t", "modified")]).map((f) => f.change)).toEqual(["added"]);
    expect(aggregateEdits([edit("t", "modified"), edit("t", "deleted")]).map((f) => f.change)).toEqual(["deleted"]);
  });
});

describe("parseUnifiedDiff", () => {
  it("numbers several hunks from their headers and skips file headers", () => {
    const hunks = parseUnifiedDiff("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n@@ -20 +20,2 @@\n-y\n+z\n+w\n");
    expect(hunks.map((h) => [h.oldStart, h.oldLines, h.lines.length])).toEqual([
      [1, 2, 3],
      [20, 1, 3],
    ]);
    expect(hunks[1]!.lines[2]).toEqual({ kind: "add", text: "w", newNo: 21 });
  });
});

describe("displayPath", () => {
  it("shows a path relative to the session folder when it lies inside it", () => {
    expect(displayPath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
    expect(displayPath("/repo2/a.ts", "/repo")).toBe("/repo2/a.ts");
    expect(displayPath("C:\\Repo\\src\\a.ts", "c:\\repo\\")).toBe("src/a.ts");
    expect(displayPath("src/a.ts", "/repo")).toBe("src/a.ts");
  });
});

describe("sessionEdits caching", () => {
  it("re-reads a call only when its result arrives, not on every event of the session", () => {
    const events = [prompt("go"), call("e1", "Edit", { file_path: "/p/a.ts", old_string: "a", new_string: "b" })];
    const pending = sessionEdits(events).byToolCall.get("e1");
    expect(sessionEdits([...events, ev("assistant_text", { text: "…" })]).byToolCall.get("e1")).toBe(pending);
    const done = sessionEdits([...events, ok("e1")]).byToolCall.get("e1");
    expect(done).not.toBe(pending);
    expect(done![0]!.status).toBe("applied");
  });
});
