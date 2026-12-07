import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { CADRE_FALLBACK, draftIntent, draftLocalRefusal } from "./draftCommands.js";

/** A `t` that returns the key and its options, so an assertion reads which sentence was chosen. */
const t = ((key: string, options?: Record<string, unknown>) =>
  `${key}${options === undefined ? "" : ` ${JSON.stringify(options)}`}`) as unknown as TFunction;

describe("draftIntent", () => {
  it("changes the draft for /model <id>, and spawns nothing", () => {
    expect(draftIntent({ kind: "model", id: "claude-opus-5" }, t)).toEqual({ kind: "model", id: "claude-opus-5" });
  });

  /** The argument stage lists the roster the moment `/model ` is typed; a bare `/model` is told so. */
  it("tells a bare /model what it is missing rather than opening a second picker", () => {
    expect(draftIntent({ kind: "openModelPicker" }, t)).toEqual({
      kind: "problem",
      message: 'session.commands.needsArgument {"name":"model"}',
    });
  });

  it("rides the spawn for the four verbs that need a session", () => {
    expect(draftIntent({ kind: "goal", objective: "ship" }, t)).toEqual({ kind: "spawn", intent: { kind: "goal", objective: "ship" } });
    expect(draftIntent({ kind: "goalStatus", status: "paused" }, t)).toEqual({ kind: "spawn", intent: { kind: "goalStatus", status: "paused" } });
    expect(draftIntent({ kind: "loop", prompt: "x", schedule: { mode: "interval", everySeconds: 300 } }, t))
      .toEqual({ kind: "spawn", intent: { kind: "loop", prompt: "x", schedule: { mode: "interval", everySeconds: 300 } } });
    expect(draftIntent({ kind: "loopStatus", status: "cleared" }, t)).toEqual({ kind: "spawn", intent: { kind: "loopStatus", status: "cleared" } });
  });

  it("refuses a loop with no interval before anything is spawned (#752)", () => {
    expect(draftIntent({ kind: "needsInterval", name: "loop" }, t))
      .toEqual({ kind: "problem", message: 'session.commands.needsInterval {"name":"loop"}' });
  });

  /** Nothing to diff, review or list before a session exists. */
  it("refuses the surfaces with the pane's own sentence", () => {
    for (const surface of ["diff", "review", "mcp"] as const) {
      expect(draftIntent({ kind: "surface", surface }, t)).toEqual({
        kind: "problem",
        message: `session.commands.refusedOnSend {"name":"${surface}"}`,
      });
    }
  });

  it("opens machine sharing for /share and refuses session-only commands", () => {
    expect(draftIntent({ kind: "surface", surface: "share" }, t)).toEqual({ kind: "share" });
    expect(draftIntent({ kind: "init", guidance: "" }, t)).toEqual({
      kind: "problem",
      message: 'session.commands.refusedOnSend {"name":"init"}',
    });
    expect(draftIntent({ kind: "newChat" }, t)).toEqual({
      kind: "problem",
      message: 'session.commands.refusedOnSend {"name":"new"}',
    });
    expect(draftIntent({ kind: "longContext", enabled: true }, t)).toEqual({
      kind: "problem",
      message: 'session.commands.refusedOnSend {"name":"1m"}',
    });
  });

  it("carries the parser's own refusals through unchanged", () => {
    expect(draftIntent({ kind: "refused", name: "model", refusal: "vendorLacksCapability" }, t))
      .toEqual({ kind: "problem", message: 'session.commands.refusedOnSend {"name":"model"}' });
    expect(draftIntent({ kind: "unsupported", name: "zap" }, t))
      .toEqual({ kind: "problem", message: 'session.commands.unsupported {"name":"zap"}' });
    expect(draftIntent({ kind: "needsArgument", name: "goal" }, t))
      .toEqual({ kind: "problem", message: 'session.commands.needsArgument {"name":"goal"}' });
    expect(draftIntent({ kind: "tooLong", name: "goal", limit: 4000 }, t))
      .toEqual({ kind: "problem", message: 'session.commands.tooLong {"limit":4000}' });
  });
});

describe("draftLocalRefusal", () => {
  it("names the three surfaces and nothing else", () => {
    const refuse = draftLocalRefusal(t);
    expect(refuse("diff")).toBe('session.commands.refusedOnSend {"name":"diff"}');
    expect(refuse("review")).toBeDefined();
    expect(refuse("mcp")).toBeDefined();
    expect(refuse("goal")).toBeUndefined();
    expect(refuse("model")).toBeUndefined();
  });
});

describe("CADRE_FALLBACK", () => {
  it("is CADRE's uniform command set, none refused", () => {
    expect(CADRE_FALLBACK.map((c) => c.name)).toEqual([
      "goal",
      "loop",
      "model",
      "compact",
      "init",
      "new",
      "status",
      "1m",
      "share",
      "diff",
      "review",
      "mcp",
    ]);
    expect(CADRE_FALLBACK.every((c) => c.source === "cadre" && c.refusal === undefined)).toBe(true);
  });
});
