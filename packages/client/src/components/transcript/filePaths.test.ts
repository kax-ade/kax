import { describe, expect, it } from "vitest";
import {
  concealsFileTarget,
  formatFileTargetPath,
  hasFilePath,
  parseFileLinkUrl,
  parseFileRef,
  segmentPaths,
  trustedFileRef,
} from "./filePaths.js";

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

  it("takes an absolute posix path whose last segment is a file", () => {
    expect(parseFileRef("/usr/share/dict/words.txt")?.path).toBe("/usr/share/dict/words.txt");
    expect(parseFileRef("C:/work/out.log")?.path).toBe("C:/work/out.log");
  });

  it("takes a windows path, and does not read the drive as a url scheme", () => {
    expect(parseFileRef("C:/work/cadre/notes.md")?.path).toBe("C:/work/cadre/notes.md");
    expect(parseFileRef("C:\\work\\out.log")?.path).toBe("C:\\work\\out.log");
  });

  it("reads a line, and a line with a column", () => {
    expect(parseFileRef("src/App.tsx:42")).toEqual({ path: "src/App.tsx", line: 42 });
    expect(parseFileRef("src/App.tsx:42:7")).toEqual({ path: "src/App.tsx", line: 42, column: 7 });
  });

  it("reads github's #L form and line ranges", () => {
    expect(parseFileRef("docs/design.md#L9")).toEqual({ path: "docs/design.md", line: 9 });
    expect(parseFileRef("docs/design.md#L10-L20")).toEqual({ path: "docs/design.md", line: 10 });
    expect(parseFileRef("docs/design.md#L10-20")).toEqual({ path: "docs/design.md", line: 10 });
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

  /**
   * **Most of these four are the bug.** Every token here was harvested from a local transcript —
   * `~/.claude/projects/**}{jsonl`, `~/.codex/sessions` — and each is a path the grammar used to
   * underline and nothing on the machine could open. See the `filePaths.ts` module header for what
   * the old rooted-path rule cost: 67% of absolute-path-shaped tokens in that corpus.
   *
   * The counts are the occurrences in the 160 largest transcripts there, which is why the ordering
   * is what it is: these are not contrived, they are the most common things an agent writes.
   */
  it("rejects an http route, which is the largest family and is not a file", () => {
    // 362, 190, 165, 126 and 100 occurrences respectively.
    expect(parseFileRef("/auth/verify")).toBeUndefined();
    expect(parseFileRef("/auth/login")).toBeUndefined();
    expect(parseFileRef("/auth/register")).toBeUndefined();
    expect(parseFileRef("/relay/v1")).toBeUndefined();
    expect(parseFileRef("/enroll/machine")).toBeUndefined();
    // And the route with a position-looking suffix, which the splitter must not rescue it with.
    expect(parseFileRef("/users/:id/profile")).toBeUndefined();
  });

  it("rejects a directory, including one that really existed", () => {
    // 735 occurrences of one worktree path like this — real when it was written, deleted by a merge.
    expect(parseFileRef("/home/dev/proj/.claude/worktrees/summary-git-width")).toBeUndefined();
    expect(parseFileRef("/work/cadre")).toBeUndefined();
    expect(parseFileRef("packages/client/src/components")).toBeUndefined();
  });

  it("rejects shell and regex text that happens to be rooted", () => {
    expect(parseFileRef("/^codex$/{buf=")).toBeUndefined();
    expect(parseFileRef("/path/to/:placeholder")).toBeUndefined();
  });

  it("rejects the dotted identifiers a transcript is full of", () => {
    // `log` is a real extension, so `console.log` stays linked — 49 occurrences, and it is the one
    // member-access shape with a genuine file extension behind it.
    expect(parseFileRef("socket.io")).toBeUndefined();
    expect(parseFileRef("daemon.info")).toBeUndefined();
    expect(parseFileRef("session.list.result")).toBeUndefined();
    expect(parseFileRef("r.rect.d")).toBeUndefined();
    // Even when it is a real filename shape, a bare `name.ext` of a language that is not one of
    // ours stays out — `daemon.info` above, and this.
    expect(parseFileRef("app.compiled")).toBeUndefined();
  });

  it("rejects a version number, whichever way it is spelled", () => {
    expect(parseFileRef("1.2.3")).toBeUndefined();
    expect(parseFileRef("v0.2.18")).toBeUndefined();
    expect(parseFileRef("0.2.18,")).toBeUndefined();
    expect(parseFileRef("v26.9.0")).toBeUndefined();
    expect(parseFileRef("127.0.0.1")).toBeUndefined();
  });

  it("rejects an extension with no file under it", () => {
    // `.ts`, `.rs`, `.go` — 785, 733 and 385 occurrences, and none of them a file. They are what
    // an agent writes when it means "a TypeScript file", and the old bare-name rule linked them
    // because `ts` is in the extension table.
    expect(parseFileRef(".ts")).toBeUndefined();
    expect(parseFileRef(".rs")).toBeUndefined();
    expect(parseFileRef(".json")).toBeUndefined();
  });

  it("rejects a github import path, which has a known extension in the wrong place", () => {
    expect(parseFileRef("github.com/AlayaGear/gear-cadre/services/api/internal/relay")).toBeUndefined();
    expect(parseFileRef("github.com/a/b")).toBeUndefined();
  });

  it("still takes a dotfile, which is a name and not an extension", () => {
    // 576 occurrences, and unlike `.ts` these are real: every Rust and Node project has one.
    expect(parseFileRef(".env")?.path).toBe(".env");
    expect(parseFileRef(".gitignore")?.path).toBe(".gitignore");
    expect(parseFileRef("apps/web/.env")?.path).toBe("apps/web/.env");
  });

  it("takes a home-relative path, which is a path and is resolved against the machine's home", () => {
    // It is a *candidate*; `pathScope` resolves it and `FileLink` checks whether it exists. The
    // grammar's job is only to say that an agent wrote a path here.
    expect(parseFileRef("~/.cadre/config.json")?.path).toBe("~/.cadre/config.json");
    expect(parseFileRef("~/notes.md")?.path).toBe("~/notes.md");
  });

  it("rejects the tilde spellings nothing here can resolve", () => {
    // A bare `~`, and `~user/…` which needs the machine's passwd database.
    expect(parseFileRef("~")).toBeUndefined();
    expect(parseFileRef("~someone/notes.md")).toBeUndefined();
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
   *
   * The two-segment bar this test used to draw was moved to `looksLikeUnparsedPath`, which is what
   * still keeps `</b>` out when the segment-relaxation runs — see the test for it below.
   */
  it("rejects a one-segment absolute path, which is a directory or a closing tag", () => {
    expect(parseFileRef("/b")).toBeUndefined();
    expect(parseFileRef("/i")).toBeUndefined();
    expect(parseFileRef("/tmp")).toBeUndefined();
    expect(parseFileRef("C:/x")).toBeUndefined();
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
    expect(trustedFileRef("~")).toBeUndefined();
    expect(trustedFileRef("~someone/notes.md")).toBeUndefined();
    expect(trustedFileRef("   ")).toBeUndefined();
  });

  it("takes a home-relative path, which the grammar accepts too", () => {
    expect(trustedFileRef("~/notes.md")).toEqual({ path: "~/notes.md" });
  });
});

describe("parseFileLinkUrl", () => {
  it("resolves Antigravity file:// URLs on Windows and POSIX, including line ranges and spaces", () => {
    expect(parseFileLinkUrl("file:///D:/cadre/packages/client/src/components/diff/DiffBlock.tsx")).toBe(
      "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx",
    );
    expect(parseFileLinkUrl("file:///D:/cadre/packages/client/src/components/diff/DiffBlock.tsx#L10-L20")).toBe(
      "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx#L10-L20",
    );
    expect(parseFileLinkUrl("file:///Users/me/my%20repo/notes.md#L5-12")).toBe(
      "/Users/me/my repo/notes.md#L5-12",
    );
    expect(parseFileLinkUrl("file://localhost/work/cadre/src/App.tsx")).toBe("/work/cadre/src/App.tsx");
  });

  it("resolves Claude and Codex relative, POSIX, and Windows markdown link destinations", () => {
    expect(parseFileLinkUrl("packages/client/src/components/diff/DiffBlock.tsx#L10-L20")).toBe(
      "packages/client/src/components/diff/DiffBlock.tsx#L10-L20",
    );
    expect(parseFileLinkUrl("./notes.md")).toBe("./notes.md");
    expect(parseFileLinkUrl("my%20dir/my%20notes.md")).toBe("my dir/my notes.md");
    expect(parseFileLinkUrl("/work/cadre/src/App.tsx#L42")).toBe("/work/cadre/src/App.tsx#L42");
    expect(parseFileLinkUrl("D:\\cadre\\packages\\client\\src\\App.tsx:42:7")).toBe(
      "D:\\cadre\\packages\\client\\src\\App.tsx:42:7",
    );
  });

  it("rejects non-file targets, remote file hosts, queries, non-line hashes, and schemes", () => {
    expect(parseFileLinkUrl("file:///etc/passwd")).toBeUndefined();
    expect(parseFileLinkUrl("file://evil.host/work/App.tsx")).toBeUndefined();
    expect(parseFileLinkUrl("file:///D:/cadre/App.tsx?raw=1")).toBeUndefined();
    expect(parseFileLinkUrl("file:///D:/cadre/notes.md#section")).toBeUndefined();
    expect(parseFileLinkUrl("file:///D:/cadre/notes.md#L0")).toBeUndefined();
    expect(parseFileLinkUrl("file:///D:/cadre/notes.md%23L10")).toBeUndefined();
    expect(parseFileLinkUrl("https://example.com/App.tsx")).toBeUndefined();
    expect(parseFileLinkUrl("command:workbench.action.open.ts")).toBeUndefined();
    expect(parseFileLinkUrl("javascript:alert(1)")).toBeUndefined();
  });
});

describe("concealsFileTarget", () => {
  it("accepts a label that matches the target filename or trailing path segments", () => {
    const target = { path: "D:/cadre/packages/client/src/components/diff/DiffBlock.tsx", line: 10 };
    expect(concealsFileTarget("DiffBlock.tsx", `${target.path}#L10-L20`, target)).toBe(false);
    expect(concealsFileTarget("DiffBlock.tsx:10", `${target.path}#L10-L20`, target)).toBe(false);
    expect(concealsFileTarget("DiffBlock.tsx#L10-L20", `${target.path}#L10-L20`, target)).toBe(false);
    expect(concealsFileTarget("diff/DiffBlock.tsx", `${target.path}#L10-L20`, target)).toBe(false);
    expect(concealsFileTarget("notes.md", "./notes.md", { path: "./notes.md" })).toBe(false);
  });

  it("flags labels that name a different file, arbitrary prose, partial names, or wrong lines", () => {
    expect(concealsFileTarget("README.md", "secrets/other.ts", { path: "secrets/other.ts" })).toBe(true);
    expect(concealsFileTarget("the local notes", "./notes.md", { path: "./notes.md" })).toBe(true);
    expect(concealsFileTarget("Block.tsx", "src/DiffBlock.tsx", { path: "src/DiffBlock.tsx" })).toBe(true);
    expect(
      concealsFileTarget("DiffBlock.tsx:99", "src/DiffBlock.tsx#L10", { path: "src/DiffBlock.tsx", line: 10 }),
    ).toBe(true);
  });
});

describe("formatFileTargetPath", () => {
  it("formats paths with optional line and column", () => {
    expect(formatFileTargetPath("D:/cadre/App.tsx", {})).toBe("D:/cadre/App.tsx");
    expect(formatFileTargetPath("D:/cadre/App.tsx", { line: 10 })).toBe("D:/cadre/App.tsx:10");
    expect(formatFileTargetPath("D:/cadre/App.tsx", { line: 10, column: 4 })).toBe("D:/cadre/App.tsx:10:4");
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

describe("paths in Chinese prose (#1378)", () => {
  it.each([
    ["no space either side", "见games/rust-town/art/walk_loop.gif里面", "games/rust-town/art/walk_loop.gif"],
    ["an ideographic full stop", "动画在 games/rust-town/walk_loop.gif。", "games/rust-town/walk_loop.gif"],
    ["a full-width comma and colon", "文件：src/App.tsx，已改", "src/App.tsx"],
    ["full-width parentheses", "（见 docs/design.md）", "docs/design.md"],
    ["curly quotes", "打开“README.md”看看", "README.md"],
    ["a Windows path", "在C:\\Users\\admin\\Desktop\\a.png中", "C:\\Users\\admin\\Desktop\\a.png"],
    ["a forward-slash Windows path", "在C:/Users/admin/a.png中", "C:/Users/admin/a.png"],
    ["a position suffix", "看src/App.tsx:42的报错", "src/App.tsx:42"],
    ["ASCII punctuation outside the Chinese", "(见a/b.gif里).", "a/b.gif"],
  ])("finds the path with %s", (_name, text, expected) => {
    expect(linked(text)).toEqual([expected]);
  });

  it("keeps a Chinese directory and a Chinese file name whole", () => {
    expect(linked("看 游戏/截图.png 和 截图.png")).toEqual(["游戏/截图.png", "截图.png"]);
    expect(linked("C:\\工作\\锈镇\\截图.png")).toEqual(["C:\\工作\\锈镇\\截图.png"]);
  });

  it("reassembles the message character for character", () => {
    const text = "见games/a.gif里，C:\\x\\b.png。";
    expect(segmentPaths(text).map((segment) => segment.text).join("")).toBe(text);
  });
});
