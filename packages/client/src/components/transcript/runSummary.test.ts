import { afterEach, describe, expect, it } from "vitest";

import { changeLocale, t } from "../../i18n/index.js";
import { formatRunSummary } from "./runSummary.js";
import { runGroups, summarizeRun, type RunSummary } from "./tool-kind.js";

/**
 * The group header summarised by verb (#1094): one verb's own phrase when the run is uniform, the two
 * largest joined when it mixes, and a counted tail past that.
 */

/** A finished tool-call part, as `summarizeRun` reads one. */
function call(toolName: string, input: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { type: "tool-call", toolName, argsText: JSON.stringify(input), result: "ok", ...extra };
}

let file = 0;
const bash = () => call("Bash", { command: "ls" });
/** A distinct file each time, unless one is named: a header counts files, not calls. */
const edit = (path = `src/f${(file += 1)}.ts`) => call("Edit", { file_path: path });
const read = (path = `src/r${(file += 1)}.ts`) => call("Read", { file_path: path });
const agent = () => call("Agent", { description: "map the parser" });
const grep = () => call("Grep", { pattern: "x" });

const summary = (...parts: unknown[]): RunSummary => summarizeRun(parts);

afterEach(async () => {
  await changeLocale("en");
});

describe("a uniform run", () => {
  it("names a run of commands the way it always has", () => {
    expect(formatRunSummary(t, summary(bash(), bash(), bash()))).toBe("Ran 3 commands");
  });

  it("names a run of edits by what it did to files", () => {
    expect(formatRunSummary(t, summary(edit(), edit()))).toBe("Edited 2 files");
  });

  it("names a run of subagent calls as agents created", () => {
    expect(formatRunSummary(t, summary(agent(), agent()))).toBe("Created 2 agents");
  });

  it("is singular at one", () => {
    expect(formatRunSummary(t, summary(agent()))).toBe("Created 1 agent");
    expect(formatRunSummary(t, summary(edit()))).toBe("Edited 1 file");
    expect(formatRunSummary(t, summary(bash()))).toBe("Ran 1 command");
  });
});

describe("a mixed run", () => {
  it("joins the two kinds, largest first, and lower-cases the second clause", () => {
    expect(formatRunSummary(t, summary(bash(), edit(), bash(), edit(), bash()))).toBe(
      "Ran 3 commands, edited 2 files",
    );
  });

  it("orders by count rather than by which call arrived first", () => {
    // Edits first in the stream, but there are more commands — so commands lead.
    expect(formatRunSummary(t, summary(edit(), edit(), bash(), bash(), bash()))).toBe(
      "Ran 3 commands, edited 2 files",
    );
  });

  it("breaks a tie by the fixed kind order, so the same calls in either order read the same", () => {
    const one = formatRunSummary(t, summary(edit(), bash()));
    const other = formatRunSummary(t, summary(bash(), edit()));
    expect(one).toBe(other);
    // `VERB_ORDER` puts "ran" before "edited".
    expect(one).toBe("Ran 1 command, edited 1 file");
  });

  /**
   * **Three or more kinds: the two largest by name, the rest counted.** The cap is two because the
   * header is one line whose job is to say what the burst was; past two it is a list, not a sentence.
   */
  it("names the two largest of three kinds and counts the remainder", () => {
    const text = formatRunSummary(t, summary(bash(), bash(), bash(), edit(), edit(), read()));
    expect(text).toBe("Ran 3 commands, edited 2 files, and 1 more");
  });

  it("counts every kind left unnamed, not just one", () => {
    const text = formatRunSummary(t, summary(bash(), bash(), bash(), edit(), edit(), read(), agent(), grep()));
    // Five kinds: shell 3, edit 2, then read / agent / search at 1 each — three of them unnamed.
    expect(text).toBe("Ran 3 commands, edited 2 files, and 3 more");
  });
});

/**
 * **The header names what the rows under it name** (#1094, raised by an independent review). Keyed
 * on each call's own verb, so a fetch is never called a search and a `Write` is never called an edit;
 * and a verb that acts on files counts files, so two edits to one file are one file edited.
 */
describe("what a group counts", () => {
  it("counts the same file once, however many calls touched it", () => {
    expect(formatRunSummary(t, summary(edit("a.ts"), edit("a.ts"), edit("b.ts")))).toBe("Edited 2 files");
  });

  it("counts every file a multi-file patch touches", () => {
    const patch = "*** Begin Patch\n*** Update File: a.ts\n*** Update File: b.ts\n*** Add File: c.ts\n*** End Patch";
    expect(formatRunSummary(t, summary(call("apply_patch", { input: patch }), call("apply_patch", { input: patch })))).toBe(
      "Edited 2 files, created 1 file",
    );
  });

  it("counts every file a Codex app-server file change touches", () => {
    const change = call("fileChange", { changes: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] });
    expect(formatRunSummary(t, summary(change, bash()))).toBe("Edited 3 files, ran 1 command");
  });

  it("still counts a file call whose path it cannot read, once per call", () => {
    expect(formatRunSummary(t, summary(call("Edit", {}), call("Edit", {})))).toBe("Edited 2 files");
  });

  it("calls fetches fetches, and writes writes", () => {
    const fetch = () => call("WebFetch", { url: "https://example.com", prompt: "x" });
    expect(formatRunSummary(t, summary(fetch(), fetch()))).toBe("Fetched 2 pages");
    expect(formatRunSummary(t, summary(call("Write", { file_path: "a.ts" }), call("Write", { file_path: "b.ts" })))).toBe(
      "Created 2 files",
    );
    expect(formatRunSummary(t, summary(call("WebSearch", { query: "x" }), call("WebSearch", { query: "y" })))).toBe(
      "Ran 2 web searches",
    );
  });
});

describe("while the run is still going", () => {
  it("uses the running forms, for the lead and the clause alike", () => {
    const running = summary(bash(), edit(), call("Bash", { command: "sleep 1" }, { result: undefined }));
    expect(running.inFlight).toBe(true);
    expect(formatRunSummary(t, running)).toBe("Running 2 commands, editing 1 file");
  });

  /**
   * **Streaming must not flicker.** The header is re-rendered as each call joins the group; its words
   * must depend only on the counts, so a call arriving that does not change the ranking leaves the
   * *structure* of the sentence alone — and the moment the last call settles, only the tense changes.
   */
  it("keeps its structure as calls stream in, changing only when the counts do", () => {
    const stream = [bash(), edit(), bash(), edit(), bash()];
    const seen = stream.map((_, end) => formatRunSummary(t, summary(...stream.slice(0, end + 1))));
    expect(seen).toEqual([
      "Ran 1 command",
      "Ran 1 command, edited 1 file",
      "Ran 2 commands, edited 1 file",
      "Ran 2 commands, edited 2 files",
      "Ran 3 commands, edited 2 files",
    ]);
  });

  it("changes only its tense when the last call in flight finishes", () => {
    const inFlight = summary(bash(), edit(), call("Bash", { command: "x" }, { result: undefined }));
    const settled = summary(bash(), edit(), bash());
    expect(formatRunSummary(t, inFlight)).toBe("Running 2 commands, editing 1 file");
    expect(formatRunSummary(t, settled)).toBe("Ran 2 commands, edited 1 file");
  });
});

describe("at zero", () => {
  /** A run is never empty in practice, but a header that rendered nothing would be an invisible button. */
  it("still says something rather than rendering an empty header", () => {
    expect(formatRunSummary(t, summary())).toBe("Used 0 tools");
  });

  it("names no kind with a zero count", () => {
    expect(runGroups(summary(bash(), bash())).groups).toEqual([{ verb: "ran", count: 2 }]);
  });
});

describe("in Chinese", () => {
  it("uses counters and the 顿号 as its separator", async () => {
    await changeLocale("zh-CN");
    expect(formatRunSummary(t, summary(bash(), bash(), bash()))).toBe("已运行 3 条命令");
    expect(formatRunSummary(t, summary(edit(), edit()))).toBe("已编辑 2 个文件");
    expect(formatRunSummary(t, summary(agent()))).toBe("已创建 1 个代理");
    expect(formatRunSummary(t, summary(bash(), bash(), bash(), edit(), edit()))).toBe("已运行 3 条命令、已编辑 2 个文件");
  });

  it("counts the unnamed kinds with its own tail", async () => {
    await changeLocale("zh-CN");
    expect(formatRunSummary(t, summary(bash(), bash(), bash(), edit(), edit(), read()))).toBe(
      "已运行 3 条命令、已编辑 2 个文件，另有 1 类",
    );
  });

  it("uses the running forms in flight", async () => {
    await changeLocale("zh-CN");
    const running = summary(bash(), edit(), call("Bash", { command: "x" }, { result: undefined }));
    expect(formatRunSummary(t, running)).toBe("正在运行 2 条命令、正在编辑 1 个文件");
  });
});
