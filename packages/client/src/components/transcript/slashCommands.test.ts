import { describe, expect, it } from "vitest";
import type { SlashCommand } from "@cadre/protocol";
import {
  buildInitPrompt,
  CADRE_COMMANDS,
  initTargetFile,
  OBJECTIVE_LIMIT,
  parseSlashInput,
} from "./slashCommands.js";

/** Everything CADRE implements, as an unrefused advertisement — the ordinary claude session. */
const ADVERTISED: SlashCommand[] = [
  ...CADRE_COMMANDS.map((name) => ({ name, source: "cadre" as const })),
  { name: "compact", source: "vendor", description: "Compact the context" },
  { name: "rewind", source: "vendor" },
];

const parse = (text: string, commands: readonly SlashCommand[] = ADVERTISED) =>
  parseSlashInput(text, commands);

describe("what is not a CADRE command", () => {
  it("leaves ordinary text alone", () => {
    expect(parse("hello there")).toBeUndefined();
    expect(parse("see src/foo")).toBeUndefined();
  });

  /** A vendor command is typed into the message and sent, which is the whole of its handling. */
  it("passes an advertised vendor command through", () => {
    expect(parse("/compact")).toEqual({ kind: "compact" });
    expect(parse("/compact", [])).toEqual({ kind: "compact" });
    expect(parse("/compact instructions", [])).toEqual({ kind: "unsupported", name: "compact" });
    expect(parse("/rewind 3")).toBeUndefined();
  });

  it("passes a command nobody advertised through", () => {
    expect(parse("/doctor")).toBeUndefined();
  });

  /** Offset 0 of the draft, matching `findSlashQuery` — the menu and the dispatch agree or neither works. */
  it("ignores a slash that is not at the start", () => {
    expect(parse("please /goal ship it")).toBeUndefined();
    expect(parse("first\n/goal ship it")).toBeUndefined();
  });
});

describe("/model", () => {
  it("opens the picker when given nothing", () => {
    expect(parse("/model")).toEqual({ kind: "openModelPicker" });
    expect(parse("/model   ")).toEqual({ kind: "openModelPicker" });
  });

  /**
   * **An id no list names is the point, not an edge case.** Nothing in the stack validates a model
   * id — `set_model("no-such-model-xyz")` answers success on claude and fails only when a turn runs
   * — so refusing one here would invent a check the daemon does not perform.
   */
  it("takes any id verbatim", () => {
    expect(parse("/model glm-5.3")).toEqual({ kind: "model", id: "glm-5.3" });
    expect(parse("/model  claude-opus-5[1m] ")).toEqual({ kind: "model", id: "claude-opus-5[1m]" });
  });

  it("reports the daemon's refusal rather than sending anything", () => {
    const refused: SlashCommand[] = [
      { name: "model", source: "cadre", refusal: "vendorLacksCapability" },
    ];
    expect(parse("/model glm-5.3", refused))
      .toEqual({ kind: "refused", name: "model", refusal: "vendorLacksCapability" });
    expect(parse("/model", refused))
      .toEqual({ kind: "refused", name: "model", refusal: "vendorLacksCapability" });
  });
});

describe("/goal", () => {
  it("sets an objective", () => {
    expect(parse("/goal the suite is green")).toEqual({
      kind: "goal",
      objective: "the suite is green",
    });
  });

  it("reads the three status words", () => {
    expect(parse("/goal clear")).toEqual({ kind: "goalStatus", status: "cleared" });
    expect(parse("/goal pause")).toEqual({ kind: "goalStatus", status: "paused" });
    expect(parse("/goal resume")).toEqual({ kind: "goalStatus", status: "active" });
  });

  /**
   * A status word is only a status word when it is the whole argument. `/goal clear the backlog` is
   * an objective somebody wrote, and reading it as "clear" would throw their goal away.
   */
  it("treats a status word with more after it as an objective", () => {
    expect(parse("/goal clear the backlog"))
      .toEqual({ kind: "goal", objective: "clear the backlog" });
  });

  it("asks for the condition when given none", () => {
    expect(parse("/goal")).toEqual({ kind: "needsArgument", name: "goal" });
    expect(parse("/goal    ")).toEqual({ kind: "needsArgument", name: "goal" });
  });

  /** The one vendor bound worth keeping, from the goal/loop design §5. */
  it("refuses an objective past the limit", () => {
    expect(parse(`/goal ${"x".repeat(OBJECTIVE_LIMIT)}`)).toMatchObject({ kind: "goal" });
    expect(parse(`/goal ${"x".repeat(OBJECTIVE_LIMIT + 1)}`))
      .toEqual({ kind: "tooLong", name: "goal", limit: OBJECTIVE_LIMIT });
  });
});

describe("/loop", () => {
  it("reads an interval and the prompt after it", () => {
    expect(parse("/loop 5m check the deploy")).toEqual({
      kind: "loop",
      prompt: "check the deploy",
      schedule: { mode: "interval", everySeconds: 300 },
    });
  });

  it("knows seconds, minutes and hours", () => {
    expect(parse("/loop 90s x")).toMatchObject({ schedule: { mode: "interval", everySeconds: 90 } });
    expect(parse("/loop 2h x")).toMatchObject({ schedule: { mode: "interval", everySeconds: 7200 } });
  });

  /**
   * No interval is refused, not sent as a self-paced loop (#752): the daemon refuses `dynamic` as
   * "not supported yet", so the reader is told what to type instead.
   */
  it("asks for an interval when the first word is not one", () => {
    expect(parse("/loop check the deploy")).toEqual({ kind: "needsInterval", name: "loop" });
  });

  /**
   * The clamp is the engine's, not the client's: it bounds `[60, 86_400]`. Parsing `30s` faithfully
   * and letting the daemon clamp keeps one authority for the rule, rather than two that can drift.
   */
  it("parses a period below the engine's floor rather than second-guessing it", () => {
    expect(parse("/loop 30s x")).toMatchObject({ schedule: { mode: "interval", everySeconds: 30 } });
  });

  it("reads the three status words", () => {
    expect(parse("/loop clear")).toEqual({ kind: "loopStatus", status: "cleared" });
    expect(parse("/loop pause")).toEqual({ kind: "loopStatus", status: "paused" });
    expect(parse("/loop resume")).toEqual({ kind: "loopStatus", status: "active" });
  });

  it("asks for a prompt when given none, interval or not", () => {
    expect(parse("/loop")).toEqual({ kind: "needsArgument", name: "loop" });
    expect(parse("/loop 5m")).toEqual({ kind: "needsArgument", name: "loop" });
  });
});

describe("the surface commands", () => {
  it("names the surface to open", () => {
    expect(parse("/diff")).toEqual({ kind: "surface", surface: "diff" });
    expect(parse("/review")).toEqual({ kind: "surface", surface: "review" });
    expect(parse("/mcp")).toEqual({ kind: "surface", surface: "mcp" });
  });

  /** An argument to a command that takes none is ignored rather than refused. */
  it("ignores an argument", () => {
    expect(parse("/diff whatever")).toEqual({ kind: "surface", surface: "diff" });
  });
});

/**
 * A newer daemon can advertise a `cadre` command this build cannot dispatch. Sending it as text
 * would leak `/whatever` to the vendor — the shadowing failure arriving by version skew.
 */
describe("a cadre command this build does not know", () => {
  it("is refused rather than forwarded", () => {
    expect(parse("/whatever", [{ name: "whatever", source: "cadre" }]))
      .toEqual({ kind: "unsupported", name: "whatever" });
  });
});

describe("#998 §2 deferred slash commands", () => {
  const allCadre = CADRE_COMMANDS.map((name) => ({ name, source: "cadre" as const }));

  it("gates /compact on daemon refusal when advertised", () => {
    expect(parseSlashInput("/compact", allCadre)).toEqual({ kind: "compact" });
    expect(parseSlashInput("/compact", [{ name: "compact", source: "vendor" }])).toEqual({ kind: "compact" });
    expect(
      parseSlashInput("/compact", [
        { name: "compact", source: "cadre", refusal: "vendorLacksCapability" },
      ]),
    ).toEqual({ kind: "refused", name: "compact", refusal: "vendorLacksCapability" });
  });

  it("parses /init and targets each vendor's own instructions file", () => {
    expect(parseSlashInput("/init", allCadre)).toEqual({ kind: "init", guidance: "" });
    expect(parseSlashInput("/init focus on tests", allCadre)).toEqual({
      kind: "init",
      guidance: "focus on tests",
    });
    expect(initTargetFile("claude")).toBe("CLAUDE.md");
    expect(initTargetFile("codex")).toBe("AGENTS.md");
    expect(initTargetFile("gemini")).toBe("GEMINI.md");
    expect(buildInitPrompt("gemini", "focus on tests")).toContain("GEMINI.md");
    expect(buildInitPrompt("gemini", "focus on tests")).toContain("focus on tests");
  });

  it("parses /new, /1m on|off, /status, and /share", () => {
    expect(parseSlashInput("/new", allCadre)).toEqual({ kind: "newChat" });
    expect(parseSlashInput("/1m on", allCadre)).toEqual({ kind: "longContext", enabled: true });
    expect(parseSlashInput("/1m off", allCadre)).toEqual({ kind: "longContext", enabled: false });
    expect(parseSlashInput("/1m", allCadre)).toEqual({ kind: "needsArgument", name: "1m" });
    expect(parseSlashInput("/status", allCadre)).toEqual({ kind: "surface", surface: "status" });
    expect(parseSlashInput("/share", allCadre)).toEqual({ kind: "surface", surface: "share" });
  });
});
