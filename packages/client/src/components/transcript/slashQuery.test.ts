import { describe, expect, it } from "vitest";
import type { SlashCommand } from "@cadre/protocol";
import { findSlashQuery, matchCommands, matchSlashRows, replaceSlashQuery, replaceSlashRow } from "./slashQuery.js";

const cmd = (name: string, source: "cadre" | "vendor" = "cadre") => ({ name, source }) as const;
/** A run on the name stage: what every `findSlashQuery` case before the argument stage existed asserted. */
const name = (query: string) => ({ start: 0, query, stage: "name", command: undefined });

describe("findSlashQuery", () => {
  it("opens on a bare slash at the very start", () => {
    expect(findSlashQuery("/", 1)).toEqual(name(""));
  });

  it("reads what has been typed after it", () => {
    expect(findSlashQuery("/mod", 4)).toEqual(name("mod"));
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

  /**
   * The name ends at the first space. What follows is the **argument stage** for a command that has
   * an argument grammar, and nothing at all for one that does not — `/diff x` closes the menu as it
   * always did, because there is nothing to offer for `x`.
   */
  it("closes once the name of an argumentless command is settled", () => {
    expect(findSlashQuery("/diff x", 7)).toBeUndefined();
    expect(findSlashQuery("/compact x", 10)).toBeUndefined();
    expect(findSlashQuery("/mcp ", 5)).toBeUndefined();
  });

  it("moves to the argument once the name is complete and a space typed", () => {
    expect(findSlashQuery("/goal ", 6)).toEqual({ start: 6, query: "", stage: "argument", command: "goal" });
    expect(findSlashQuery("/goal pa", 8)).toEqual({ start: 6, query: "pa", stage: "argument", command: "goal" });
    expect(findSlashQuery("/model cl", 9)).toEqual({ start: 7, query: "cl", stage: "argument", command: "model" });
    // Several spaces are one gap.
    expect(findSlashQuery("/loop   5", 9)).toEqual({ start: 8, query: "5", stage: "argument", command: "loop" });
  });

  /**
   * **Only the first argument word.** `/goal ship it` is free text after `ship`, and `/loop 5m do x`
   * is a prompt after `5m` — the menu has had its say, and a menu over a prompt would be a menu over
   * most of what people type.
   */
  it("has its say only on the first argument word", () => {
    expect(findSlashQuery("/goal pause ", 12)).toBeUndefined();
    expect(findSlashQuery("/loop 5m do", 11)).toBeUndefined();
    // The caret moved back inside the first word is still the first word.
    expect(findSlashQuery("/loop 5m do", 7)).toEqual({ start: 6, query: "5", stage: "argument", command: "loop" });
    // And in the gap before it there is nothing to complete yet either.
    expect(findSlashQuery("/goal  pause", 6)).toBeUndefined();
  });

  /** The caret is inside the name while it is still being edited, wherever in it that is. */
  it("stays open while the caret is inside the name", () => {
    expect(findSlashQuery("/model", 3)).toEqual(name("mo"));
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

describe("matchSlashRows", () => {
  const COMMANDS: SlashCommand[] = [cmd("goal"), cmd("model"), cmd("compact", "vendor")];
  const MODELS = [{ id: "claude-sonnet-5", label: "Sonnet 5" }, { id: "claude-opus-5", label: "Opus 5" }];
  const at = (text: string) => findSlashQuery(text, text.length)!;
  const values = (rows: ReturnType<typeof matchSlashRows>) =>
    rows.map((row) => (row.kind === "argument" ? row.value : `/${row.command.name}`));

  it("offers the command rows on the name stage", () => {
    expect(matchSlashRows("go", COMMANDS, at("/go"), MODELS)).toEqual([{ kind: "command", command: cmd("goal") }]);
    expect(values(matchSlashRows("", COMMANDS, at("/"), MODELS))).toEqual(["/goal", "/model", "/compact"]);
  });

  it("offers goal's status words, prefix first", () => {
    expect(values(matchSlashRows("", COMMANDS, at("/goal "), MODELS))).toEqual(["pause", "resume", "clear"]);
    expect(values(matchSlashRows("re", COMMANDS, at("/goal re"), MODELS))).toEqual(["resume"]);
  });

  it("offers loop's intervals before its status words", () => {
    expect(values(matchSlashRows("", COMMANDS, at("/loop "), MODELS)))
      .toEqual(["5m", "10m", "30m", "1h", "pause", "resume", "clear"]);
  });

  it("offers the roster for /model, with labels, and matches on either", () => {
    expect(matchSlashRows("", COMMANDS, at("/model "), MODELS)).toEqual([
      { kind: "argument", value: "claude-sonnet-5", label: "Sonnet 5" },
      { kind: "argument", value: "claude-opus-5", label: "Opus 5" },
    ]);
    expect(values(matchSlashRows("opus", COMMANDS, at("/model opus"), MODELS))).toEqual(["claude-opus-5"]);
    expect(values(matchSlashRows("claude-s", COMMANDS, at("/model claude-s"), MODELS))).toEqual(["claude-sonnet-5"]);
  });

  /** Free text wins: an argument that is none of the words closes the menu rather than blocking it. */
  it("closes on free text", () => {
    expect(matchSlashRows("ship", COMMANDS, at("/goal ship"), MODELS)).toEqual([]);
  });
});

describe("replaceSlashRow", () => {
  it("swaps the argument word and lands past one space", () => {
    const run = findSlashQuery("/goal pa", 8)!;
    expect(replaceSlashRow("/goal pa", run, 8, { kind: "argument", value: "pause" }))
      .toEqual({ text: "/goal pause ", caret: 12 });
  });

  it("keeps what follows the word and adds no second space", () => {
    const run = findSlashQuery("/loop 5 do it", 7)!;
    expect(replaceSlashRow("/loop 5 do it", run, 7, { kind: "argument", value: "5m" }))
      .toEqual({ text: "/loop 5m do it", caret: 8 });
  });

  /**
   * An argument word is one token, so choosing a row replaces **the whole word**, not the part before
   * the caret. With the caret moved back inside `5m`, choosing `5m` used to produce `/loop 5mm do` —
   * the tail of the word survived beside the completion. Raised by an independent review. This is
   * where the argument stage differs from the name stage, which keeps what follows the caret on
   * purpose (`/moxx` → `/model xx`): a name may be followed by an argument, a word by nothing of its own.
   */
  it("replaces the whole word when the caret is inside it", () => {
    const run = findSlashQuery("/loop 5m do", 7)!;
    // The existing space after the word is kept, so the caret lands right after `5m`.
    expect(replaceSlashRow("/loop 5m do", run, 7, { kind: "argument", value: "5m" }))
      .toEqual({ text: "/loop 5m do", caret: 8 });
    const inPause = findSlashQuery("/goal pause", 8)!;
    expect(replaceSlashRow("/goal pause", inPause, 8, { kind: "argument", value: "resume" }))
      .toEqual({ text: "/goal resume ", caret: 13 });
  });

  it("still completes a name the way it did", () => {
    const run = findSlashQuery("/go", 3)!;
    expect(replaceSlashRow("/go", run, 3, { kind: "command", command: cmd("goal") }))
      .toEqual({ text: "/goal ", caret: 6 });
  });
});
