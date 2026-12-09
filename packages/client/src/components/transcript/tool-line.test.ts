import { describe, expect, it } from "vitest";

import { outputLines, resultText, toolFilePath, toolHeadline } from "./tool-line.js";

describe("toolHeadline", () => {
  it("extracts headlines and file paths for Antigravity tools", () => {
    expect(toolHeadline("run_command", { CommandLine: "pnpm test" })).toBe("pnpm test");
    expect(toolHeadline("read_file", { Path: "D:\\cadre\\AGENTS.md" })).toBe("D:\\cadre\\AGENTS.md");
    expect(toolFilePath("read_file", { Path: "D:\\cadre\\AGENTS.md" })).toBe("D:\\cadre\\AGENTS.md");
    expect(toolFilePath("edit_file", { Path: "D:\\cadre\\src\\a.ts" })).toBe("D:\\cadre\\src\\a.ts");
    expect(toolFilePath("write_file", { Path: "D:\\cadre\\src\\b.ts" })).toBe("D:\\cadre\\src\\b.ts");
    expect(toolHeadline("search_web", { query: "cadre" })).toBe("cadre");
    expect(toolHeadline("invoke_subagent", { Role: "Auditor", TypeName: "research" })).toBe("Auditor");
  });
  it("names the command a Bash call runs, not just the program", () => {
    // The activity strip deliberately shows only the first word; this line is the record of what
    // ran, so it carries the whole command. Claude Code's own transcript reads `Bash(cargo test
    // --workspace)`, and the flags are the half that says which run this was.
    expect(toolHeadline("Bash", { command: "cargo test --workspace" })).toBe(
      "cargo test --workspace",
    );
  });

  it("names the file an edit touched", () => {
    expect(toolHeadline("Edit", { file_path: "packages/client/src/App.tsx" })).toBe(
      "packages/client/src/App.tsx",
    );
    expect(toolHeadline("Read", { file_path: "DESIGN.md" })).toBe("DESIGN.md");
    expect(toolHeadline("Write", { file_path: "a/b.txt" })).toBe("a/b.txt");
  });

  it("reads a notebook edit's own path key before the generic one", () => {
    expect(toolHeadline("NotebookEdit", { notebook_path: "n.ipynb", file_path: "wrong.txt" })).toBe(
      "n.ipynb",
    );
  });

  it("names the pattern a search looked for", () => {
    expect(toolHeadline("Grep", { pattern: "TODO\\(.*\\)" })).toBe("TODO\\(.*\\)");
    expect(toolHeadline("Glob", { pattern: "**/*.tsx" })).toBe("**/*.tsx");
  });

  it("keeps the tail of an over-long path, because the filename is the informative end", () => {
    // CSS can only cut the *end* of a line, and the end of a path is the one part that has to
    // survive — so this is the clip that still happens here.
    const path = `packages/client/src/${"nested/".repeat(30)}Component.tsx`;
    const headline = toolHeadline("Read", { file_path: path });
    expect(headline).toMatch(/Component\.tsx$/u);
    expect(headline!.length).toBeLessThanOrEqual(97);
    expect(headline!.startsWith("…")).toBe(true);
  });

  /**
   * The opposite case, and it is **not** clipped here.
   *
   * The header row truncates in CSS while the block is closed, and CSS cuts the same end a `head`
   * clip would — so doing it twice only throws away letters the pane had room for. A constant here
   * was a hard ceiling on a `Bash(...)` line however wide the pane got, which is what the reader
   * noticed. The pane decides now.
   */
  it("hands over a whole command, and lets the pane decide how much of it fits", () => {
    const command = `pnpm exec vitest run ${"--reporter=verbose ".repeat(20)}`.trim();
    expect(toolHeadline("Bash", { command })).toBe(command);
    expect(toolHeadline("Bash", { command })).not.toMatch(/…$/u);
  });

  it("has nothing to add for a tool it does not know", () => {
    // The tool name alone is still drawn; inventing a headline out of an arbitrary input object
    // would put a random key on the line.
    expect(toolHeadline("SomeFutureTool", { whatever: 1 })).toBeUndefined();
  });

  it("declines a non-string argument rather than rendering [object Object]", () => {
    expect(toolHeadline("Bash", { command: { nested: true } })).toBeUndefined();
    expect(toolHeadline("Read", {})).toBeUndefined();
    expect(toolHeadline("Read", "not an object")).toBeUndefined();
  });

  it("does not split a surrogate pair when it clips", () => {
    // On the path side, which is where a clip still happens. Model output carries emoji as a matter
    // of routine, and `slice` at a fixed index can leave a lone surrogate that paints as `�`.
    const headline = toolHeadline("Read", { file_path: `${"🙂".repeat(80)}/x.ts` });
    expect(headline).not.toMatch(/^[\uD800-\uDFFF]/u);
    expect(headline).toMatch(/x\.ts$/u);
  });
});

describe("resultText", () => {
  it("passes a string through", () => {
    expect(resultText("ok")).toBe("ok");
  });

  it("pretty-prints a structured result", () => {
    expect(resultText({ files: 2 })).toBe('{\n  "files": 2\n}');
  });

  it("is empty for a result that carries nothing", () => {
    expect(resultText("")).toBe("");
    expect(resultText(undefined)).toBe("");
    expect(resultText(null)).toBe("");
    expect(resultText({})).toBe("");
  });
});

describe("outputLines", () => {
  it("returns every line, because a closed call now shows none of them", () => {
    // The three-line preview is gone with requirement 7: closed is the header alone, open is
    // everything. So there is no limit left to test and no held-back count to report.
    const text = ["one", "two", "three", "four", "five"].join("\n");
    expect(outputLines(text)).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("does not turn a trailing newline into an empty row", () => {
    // Tool output almost always ends in one, and keeping it would put a blank line under every
    // single result.
    expect(outputLines("one\ntwo\nthree\n")).toEqual(["one", "two", "three"]);
  });

  it("drops several trailing newlines, not just one", () => {
    expect(outputLines("one\n\n\n")).toEqual(["one"]);
  });

  it("keeps a blank line in the middle, which is part of the output", () => {
    expect(outputLines("one\n\ntwo")).toEqual(["one", "", "two"]);
  });

  it("survives CRLF, which is what a Windows tool writes", () => {
    expect(outputLines("one\r\ntwo\r\n")).toEqual(["one", "two"]);
  });

  it("is empty for empty output", () => {
    expect(outputLines("")).toEqual([]);
  });
});
