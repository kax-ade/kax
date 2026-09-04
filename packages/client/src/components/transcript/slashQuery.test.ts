import { describe, expect, it } from "vitest";
import { findSlashQuery, matchCommands, replaceSlashQuery } from "./slashQuery.js";

const cmd = (name: string, source: "cadre" | "vendor" = "cadre") => ({ name, source }) as const;

describe("findSlashQuery", () => {
  it("opens on a bare slash at the very start", () => {
    expect(findSlashQuery("/", 1)).toEqual({ start: 0, query: "" });
  });

  it("reads what has been typed after it", () => {
    expect(findSlashQuery("/mod", 4)).toEqual({ start: 0, query: "mod" });
  });

  /**
   * The case that matters most in this repository: paths are typed constantly, and a menu that
   * opened inside one would fire on nearly every message.
   */
  it("never opens inside a path", () => {
    expect(findSlashQuery("src/foo", 7)).toBeUndefined();
    expect(findSlashQuery("see packages/client", 19)).toBeUndefined();
  });

  it("never opens on a slash that is not at offset 0", () => {
    expect(findSlashQuery("hello /goal", 11)).toBeUndefined();
    expect(findSlashQuery(" /goal", 6)).toBeUndefined();
  });

  /**
   * **Offset 0 means the draft, not the line.** A command is the whole message or it is not a
   * command — the parse at the send seam reads `text` from the start, so a menu that opened on line
   * three would offer to complete something that could never be dispatched.
   */
  it("never opens on a later line", () => {
    expect(findSlashQuery("hello\n/goal", 11)).toBeUndefined();
  });

  /** The name ends at the first space; what follows is an argument, and the menu has had its say. */
  it("closes once the command name is settled", () => {
    expect(findSlashQuery("/model glm", 10)).toBeUndefined();
    expect(findSlashQuery("/model ", 7)).toBeUndefined();
  });

  /** The caret is inside the name while it is still being edited, wherever in it that is. */
  it("stays open while the caret is inside the name", () => {
    expect(findSlashQuery("/model", 3)).toEqual({ start: 0, query: "mo" });
  });

  it("closes when the caret leaves the run entirely", () => {
    expect(findSlashQuery("/model\nsecond", 13)).toBeUndefined();
  });

  /**
   * **The caret in front of the slash is not inside the run**, which this file originally asserted
   * the other way round — an independent review caught it, and the failing scenario is worth
   * keeping: with the caret at 0 the menu opened on `/go`, and choosing `goal` inserted ahead of
   * the existing text to give `/goal /go`. The send seam disagreed, since `parseSlashInput` reads
   * the whole draft, finds an unadvertised `/go`, and forwards it to the agent as text. A menu that
   * offers a completion Enter will not perform is exactly what the two parsers exist to prevent.
   *
   * `findMentionQuery` scans backwards from `caret - 1` and so never had the hole.
   */
  it("does not open with the caret in front of the slash", () => {
    expect(findSlashQuery("/go", 0)).toBeUndefined();
    expect(findSlashQuery("/model arg", 0)).toBeUndefined();
  });

  it("refuses a caret outside the text", () => {
    expect(findSlashQuery("/goal", -1)).toBeUndefined();
    expect(findSlashQuery("/goal", 99)).toBeUndefined();
  });
});

describe("matchCommands", () => {
  const all = [cmd("goal"), cmd("loop"), cmd("model"), cmd("compact", "vendor"), cmd("mcp")];

  it("offers everything for an empty query, in the caller's order", () => {
    expect(matchCommands("", all).map((c) => c.name))
      .toEqual(["goal", "loop", "model", "compact", "mcp"]);
  });

  it("puts prefix matches ahead of the rest", () => {
    // `mcp` and `model` both start with `m`; `compact` only contains one.
    expect(matchCommands("m", all).map((c) => c.name)).toEqual(["model", "mcp", "compact"]);
  });

  it("is case-insensitive", () => {
    expect(matchCommands("GO", all).map((c) => c.name)).toEqual(["goal"]);
  });

  /** An empty result is what closes the menu, so a query nobody answers must produce one. */
  it("matches nothing for a name no command has", () => {
    expect(matchCommands("zzz", all)).toEqual([]);
  });
});

describe("replaceSlashQuery", () => {
  it("completes the name and leaves the caret ready for an argument", () => {
    expect(replaceSlashQuery("/mod", { start: 0, query: "mod" }, 4, "model"))
      .toEqual({ text: "/model ", caret: 7 });
  });

  /**
   * Completing from inside a half-typed name keeps the tail. Without this, choosing `model` at
   * caret 3 of `/moxx` would silently drop the `xx` the reader had typed.
   */
  it("keeps what follows the caret", () => {
    expect(replaceSlashQuery("/moxx", { start: 0, query: "mo" }, 3, "model"))
      .toEqual({ text: "/model xx", caret: 7 });
  });

  /** No doubled space when an argument is already being written after one. */
  it("does not add a second space", () => {
    expect(replaceSlashQuery("/mo arg", { start: 0, query: "mo" }, 3, "model"))
      .toEqual({ text: "/model arg", caret: 6 });
  });
});
