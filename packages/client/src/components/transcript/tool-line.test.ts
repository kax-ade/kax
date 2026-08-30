import { describe, expect, it } from "vitest";

import { previewLines, resultText, toolHeadline, PREVIEW_LINES } from "./tool-line.js";

describe("toolHeadline", () => {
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
    const path = `packages/client/src/${"nested/".repeat(20)}Component.tsx`;
    const headline = toolHeadline("Read", { file_path: path });
    expect(headline).toMatch(/Component\.tsx$/u);
    expect(headline!.length).toBeLessThanOrEqual(61);
    expect(headline!.startsWith("…")).toBe(true);
  });

  it("keeps the head of an over-long command, because the program is the informative end", () => {
    const command = `pnpm exec vitest run ${"--reporter=verbose ".repeat(20)}`;
    const headline = toolHeadline("Bash", { command });
    expect(headline!.startsWith("pnpm exec vitest run")).toBe(true);
    expect(headline!.endsWith("…")).toBe(true);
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
    const headline = toolHeadline("Bash", { command: `echo ${"🙂".repeat(80)}` });
    expect(headline).not.toMatch(/[\uD800-\uDFFF]$/u);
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

describe("previewLines", () => {
  it("shows the first three lines and counts the rest", () => {
    const text = ["one", "two", "three", "four", "five"].join("\n");
    expect(previewLines(text)).toEqual({ shown: ["one", "two", "three"], hidden: 2 });
  });

  it("hides nothing when the output already fits", () => {
    expect(previewLines("one\ntwo")).toEqual({ shown: ["one", "two"], hidden: 0 });
  });

  it("does not count a trailing newline as a fourth line", () => {
    // Tool output almost always ends in one, and counting it would put "… +1 lines" under every
    // three-line result with nothing behind it.
    expect(previewLines("one\ntwo\nthree\n")).toEqual({
      shown: ["one", "two", "three"],
      hidden: 0,
    });
  });

  it("survives CRLF, which is what a Windows tool writes", () => {
    expect(previewLines("one\r\ntwo\r\n")).toEqual({ shown: ["one", "two"], hidden: 0 });
  });

  it("is empty for empty output", () => {
    expect(previewLines("")).toEqual({ shown: [], hidden: 0 });
  });

  it("counts three as the default preview, so the component and the tests agree", () => {
    expect(PREVIEW_LINES).toBe(3);
  });
});
