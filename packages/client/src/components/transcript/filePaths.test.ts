import { describe, expect, it } from "vitest";
import { hasFilePath, parseFileRef, segmentPaths, trustedFileRef } from "./filePaths.js";

/** The link text of every path segment, in order — what a reader would see underlined. */
function linked(text: string): string[] {
  return segmentPaths(text)
    .filter((segment) => segment.kind === "path")
    .map((segment) => segment.text);
}

describe("parseFileRef", () => {
  it("takes a path with a separator", () => {
    expect(parseFileRef("packages/client/src/App.tsx")?.path).toBe("packages/client/src/App.tsx");
  });

  it("takes a bare filename with a known extension", () => {
    expect(parseFileRef("App.tsx")?.path).toBe("App.tsx");
    expect(parseFileRef("mod.rs")?.path).toBe("mod.rs");
  });

  it("takes a bare filename with no extension when the whole name is known", () => {
    expect(parseFileRef("Makefile")?.path).toBe("Makefile");
    expect(parseFileRef("Cargo.toml")?.path).toBe("Cargo.toml");
  });

  it("takes an absolute posix path with no extension", () => {
    expect(parseFileRef("/etc/hosts")?.path).toBe("/etc/hosts");
  });

  it("takes a windows path, and does not read the drive as a url scheme", () => {
    expect(parseFileRef("C:/work/cadre/notes.md")?.path).toBe("C:/work/cadre/notes.md");
    expect(parseFileRef("C:\\work\\out.log")?.path).toBe("C:\\work\\out.log");
  });

  it("reads a line, and a line with a column", () => {
    expect(parseFileRef("src/App.tsx:42")).toEqual({ path: "src/App.tsx", line: 42 });
    expect(parseFileRef("src/App.tsx:42:7")).toEqual({ path: "src/App.tsx", line: 42, column: 7 });
  });

  it("reads github's #L form", () => {
    expect(parseFileRef("docs/design.md#L9")).toEqual({ path: "docs/design.md", line: 9 });
  });

  it("drops the punctuation a sentence puts around a path", () => {
    expect(parseFileRef("(src/App.tsx)")?.path).toBe("src/App.tsx");
    expect(parseFileRef("src/App.tsx.")?.path).toBe("src/App.tsx");
    expect(parseFileRef("src/App.tsx,")?.path).toBe("src/App.tsx");
    expect(parseFileRef("src/App.tsx:")?.path).toBe("src/App.tsx");
  });

  /* The two rejections the feature lives or dies by — see the module header. */

  it("rejects a bare word", () => {
    expect(parseFileRef("design")).toBeUndefined();
    expect(parseFileRef("main")).toBeUndefined();
  });

  it("rejects a dotted hostname", () => {
    expect(parseFileRef("relay.example.com")).toBeUndefined();
    expect(parseFileRef("api.alayalab.ai")).toBeUndefined();
  });

  it("rejects a separator used as English", () => {
    expect(parseFileRef("and/or")).toBeUndefined();
    expect(parseFileRef("read/write")).toBeUndefined();
    expect(parseFileRef("n/a")).toBeUndefined();
    expect(parseFileRef("24/7")).toBeUndefined();
  });

  it("rejects a url", () => {
    expect(parseFileRef("https://example.com/a/b.ts")).toBeUndefined();
    expect(parseFileRef("mailto:someone@example.com")).toBeUndefined();
    expect(parseFileRef("cadre://join?relay=x")).toBeUndefined();
  });

  it("rejects a home-relative path, which nothing here can resolve", () => {
    expect(parseFileRef("~/.cadre/gui")).toBeUndefined();
    expect(parseFileRef("~/notes.md")).toBeUndefined();
  });

  it("rejects a run of separators", () => {
    expect(parseFileRef("/")).toBeUndefined();
    expect(parseFileRef("...")).toBeUndefined();
    expect(parseFileRef("./")).toBeUndefined();
  });

  /**
   * The closing tag of an HTML element, which is the case that reddened CI.
   *
   * `remarkHtmlAsText` renders markup an agent emitted as literal text, so `</b>` arrives here as
   * the candidate `/b` — rooted, one segment. Linking it split the very text node that rule exists
   * to keep whole, and the transcript stopped showing `<b>markup</b>` as one string.
   */
  it("rejects a one-segment absolute path, which is a directory or a closing tag", () => {
    expect(parseFileRef("/b")).toBeUndefined();
    expect(parseFileRef("/i")).toBeUndefined();
    expect(parseFileRef("/tmp")).toBeUndefined();
    // Two segments is still enough when there is no extension to go on.
    expect(parseFileRef("/etc/hosts")?.path).toBe("/etc/hosts");
    // And a drive counts as the first of the two, so a file at the root of one still qualifies.
    expect(parseFileRef("C:/x")?.path).toBe("C:/x");
  });

  it("leaves an html run whole rather than linking the closing tag", () => {
    expect(linked("the model wrote <b>markup</b> here")).toEqual([]);
    expect(segmentPaths("the model wrote <b>markup</b> here")).toEqual([
      { kind: "text", text: "the model wrote <b>markup</b> here" },
    ]);
  });

  it("rejects a zero line number rather than reading it as a position", () => {
    expect(parseFileRef("src/App.tsx:0")?.line).toBeUndefined();
  });

  /**
   * A column reaches the editor as `startColumn`, so it has to be as real as the line is. Both of
   * these used to pass straight through: `0` where the axis is 1-based, and a run of digits that
   * `Number` widens past the safe range.
   *
   * The **line survives** an unusable column: the suffix was still a position, and throwing the
   * whole reference away over its second half would leave a path that had a line unlinked.
   */
  it("drops an unusable column and keeps the line", () => {
    expect(parseFileRef("src/App.tsx:42:0")).toEqual({ path: "src/App.tsx", line: 42 });
    expect(parseFileRef("src/App.tsx:42:99999999999999999999")).toEqual({
      path: "src/App.tsx",
      line: 42,
    });
  });
});

describe("trustedFileRef", () => {
  it("takes a path the grammar would refuse, because the tool declared it a file", () => {
    // No known extension and no explicit root: `parseFileRef` is right to refuse this in prose and
    // wrong to refuse it from a `file_path` field.
    expect(parseFileRef("scripts/build")).toBeUndefined();
    expect(trustedFileRef("scripts/build")).toEqual({ path: "scripts/build" });
  });

  it("still reads a position off it", () => {
    expect(trustedFileRef("scripts/build:12")).toEqual({ path: "scripts/build", line: 12 });
  });

  it("still refuses what this client could not open whatever it is called", () => {
    expect(trustedFileRef("https://example.com/x")).toBeUndefined();
    expect(trustedFileRef("~/.cadre/gui")).toBeUndefined();
    expect(trustedFileRef("   ")).toBeUndefined();
  });
});

describe("segmentPaths", () => {
  it("leaves a run with no path as one text segment", () => {
    expect(segmentPaths("nothing to see here")).toEqual([
      { kind: "text", text: "nothing to see here" },
    ]);
  });

  it("splits a path out of a sentence and keeps the sentence intact", () => {
    const segments = segmentPaths("I fixed the guard in src/App.tsx:42 and moved on.");
    expect(segments.map((s) => s.text).join("")).toBe(
      "I fixed the guard in src/App.tsx:42 and moved on.",
    );
    expect(linked("I fixed the guard in src/App.tsx:42 and moved on.")).toEqual([
      "src/App.tsx:42",
    ]);
  });

  it("leaves the full stop after a path as prose", () => {
    const segments = segmentPaths("see src/App.tsx.");
    expect(segments).toEqual([
      { kind: "text", text: "see " },
      { kind: "path", text: "src/App.tsx", ref: { path: "src/App.tsx" } },
      { kind: "text", text: "." },
    ]);
  });

  it("finds several paths in one run", () => {
    expect(linked("touched App.tsx, mod.rs and Cargo.toml")).toEqual([
      "App.tsx",
      "mod.rs",
      "Cargo.toml",
    ]);
  });

  it("finds the leading path of a grep line and reads its position", () => {
    const line = "packages/client/src/workbench/services.ts:889:  export async function openFileEditor(";
    const segments = segmentPaths(line);
    const first = segments.find((segment) => segment.kind === "path");
    expect(first?.kind === "path" ? first.ref : undefined).toEqual({
      path: "packages/client/src/workbench/services.ts",
      line: 889,
    });
  });

  it("does not linkify a sentence about a relay host", () => {
    expect(linked("the relay at relay.example.com is up")).toEqual([]);
  });

  it("reassembles to the original text whatever it found", () => {
    const samples = [
      "see src/App.tsx:42:7, then docs/design.md#L9.",
      "and/or read/write n/a",
      "(packages/client/src/App.tsx) [Cargo.toml]",
      "",
    ];
    for (const sample of samples) {
      expect(segmentPaths(sample).map((segment) => segment.text).join("")).toBe(sample);
    }
  });
});

describe("hasFilePath", () => {
  it("answers for a run with and without one", () => {
    expect(hasFilePath("open src/App.tsx")).toBe(true);
    expect(hasFilePath("open the file")).toBe(false);
  });
});
