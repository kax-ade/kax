import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { automationOf, cadenceKey, isControllable, isTerminal } from "./automation.js";

function event(kind: string, data: unknown, seq = 0): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts: "2026-09-01T00:00:00.000Z",
    event: { kind: kind as SessionEventMsg["event"]["kind"], data },
  } as SessionEventMsg;
}

function loopEvent(over: Record<string, unknown> = {}, seq = 0): SessionEventMsg {
  return event(
    "loop",
    {
      status: "active",
      source: "cadre",
      schedule: { mode: "interval", everySeconds: 300 },
      prompt: "check CI",
      fires: 0,
      ...over,
    },
    seq,
  );
}

describe("automationOf", () => {
  it("has nothing to draw for a session with no loop", () => {
    expect(automationOf([])).toEqual({});
    expect(automationOf([event("assistant_text", { text: "hi" })])).toEqual({});
  });

  it("reads the loop off the event", () => {
    const { loop } = automationOf([loopEvent({ setBy: "alice", maxFires: 10 })]);
    expect(loop).toMatchObject({
      status: "active",
      source: "cadre",
      mode: "interval",
      everySeconds: 300,
      prompt: "check CI",
      fires: 0,
      maxFires: 10,
      setBy: "alice",
    });
  });

  /**
   * The whole reason this is a fold and not a reducer: a `loop` event is a replacement, so the
   * newest one is the state and the ones before it are history.
   */
  it("keeps the newest event and not the first", () => {
    const { loop } = automationOf([
      loopEvent({ prompt: "first", fires: 0 }, 0),
      loopEvent({ prompt: "second", fires: 4 }, 1),
    ]);
    expect(loop?.prompt).toBe("second");
    expect(loop?.fires).toBe(4);
  });

  /**
   * A malformed event leaves the last good one standing rather than clearing the row. Coercing it
   * would render as a state the daemon never reported, and "the loop stopped" is a much worse thing
   * to say wrongly than "nothing changed".
   */
  it("ignores a malformed event and leaves the last good one standing", () => {
    const good = loopEvent({ prompt: "real" }, 0);
    for (const bad of [
      event("loop", null, 1),
      event("loop", "soon", 1),
      event("loop", { status: "active" }, 1), // no prompt, no schedule
      event("loop", { prompt: "x", schedule: { mode: "interval" } }, 1), // no status
      event("loop", { status: "active", prompt: "x" }, 1), // no schedule
      event("loop", { status: "active", prompt: "x", schedule: {} }, 1), // no mode
    ]) {
      expect(automationOf([good, bad]).loop?.prompt).toBe("real");
    }
  });

  /**
   * From an independent review: an interval with no period was accepted and **replaced** a good row
   * with one that could state no cadence at all. The protocol requires `everySeconds` for `interval`,
   * so it is malformed by definition.
   */
  it("ignores an interval with no period, and an unrecognised mode", () => {
    const good = loopEvent({ prompt: "real" }, 0);
    const noPeriod = event(
      "loop",
      { status: "active", prompt: "x", schedule: { mode: "interval" }, fires: 0 },
      1,
    );
    expect(automationOf([good, noPeriod]).loop?.prompt).toBe("real");

    const novelMode = event(
      "loop",
      { status: "active", prompt: "x", schedule: { mode: "sidereal" }, fires: 0 },
      1,
    );
    expect(automationOf([good, novelMode]).loop?.prompt).toBe("real");
  });

  /** A fractional period is not one the engine can have meant, so it is not rendered as one. */
  it("refuses a non-integer period", () => {
    const good = loopEvent({ prompt: "real" }, 0);
    const fractional = loopEvent({ schedule: { mode: "interval", everySeconds: 1.5 } }, 1);
    expect(automationOf([good, fractional]).loop?.prompt).toBe("real");
  });

  it("reports a cleared loop rather than dropping the row", () => {
    const { loop } = automationOf([loopEvent({ status: "cleared", fires: 3 })]);
    expect(loop?.status).toBe("cleared");
    expect(isTerminal(loop!)).toBe(true);
  });

  it("carries the dynamic mode's delay, and its absence", () => {
    const chosen = automationOf([
      loopEvent({ schedule: { mode: "dynamic", delaySeconds: 270 } }),
    ]).loop;
    expect(chosen).toMatchObject({ mode: "dynamic", delaySeconds: 270 });

    const notYet = automationOf([loopEvent({ schedule: { mode: "dynamic" } })]).loop;
    expect(notYet?.mode).toBe("dynamic");
    expect(notYet?.delaySeconds).toBeUndefined();
  });

  it("truncates a prompt long enough to break the line", () => {
    const { loop } = automationOf([loopEvent({ prompt: "x".repeat(400) })]);
    expect(loop!.prompt.length).toBeLessThanOrEqual(200);
    expect(loop!.prompt.endsWith("…")).toBe(true);
  });

  it("collapses whitespace, so a multi-line prompt stays one row", () => {
    const { loop } = automationOf([loopEvent({ prompt: "check\n\n  CI  \tnow" })]);
    expect(loop?.prompt).toBe("check CI now");
  });

  it("refuses a negative or non-numeric fire count rather than rendering it", () => {
    expect(automationOf([loopEvent({ fires: -3 })]).loop?.fires).toBe(0);
    expect(automationOf([loopEvent({ fires: "many" })]).loop?.fires).toBe(0);
  });
});

/**
 * The two defects the *rendered screenshot* caught, which no unit test had: the first version read
 * `every 300s` and the second `every 1m 0s`. Both are arithmetic rather than a cadence.
 */
describe("cadenceKey", () => {
  it("drops a zero seconds component, which is what made `1m 0s` wrong", () => {
    expect(cadenceKey(60)).toEqual({
      key: "session.automation.durationMinutesOnly",
      vars: { minutes: 1 },
    });
    expect(cadenceKey(300)).toEqual({
      key: "session.automation.durationMinutesOnly",
      vars: { minutes: 5 },
    });
  });

  it("keeps the seconds when they carry something", () => {
    expect(cadenceKey(90)).toEqual({
      key: "session.round.durationMinutes",
      vars: { minutes: 1, seconds: 30 },
    });
  });

  it("drops a zero minutes component too", () => {
    expect(cadenceKey(3600)).toEqual({
      key: "session.automation.durationHoursOnly",
      vars: { hours: 1 },
    });
    expect(cadenceKey(5400)).toEqual({
      key: "session.round.durationHours",
      vars: { hours: 1, minutes: 30 },
    });
  });

  it("states plain seconds below a minute", () => {
    expect(cadenceKey(30)).toEqual({ key: "session.round.durationSeconds", vars: { count: 30 } });
  });

  /** A negative period is unreachable through the schema, and must not render as a huge one. */
  it("clamps a negative period rather than wrapping it", () => {
    expect(cadenceKey(-5)).toEqual({ key: "session.round.durationSeconds", vars: { count: 0 } });
  });
});

describe("isControllable", () => {
  it("is true only for CADRE's own engine", () => {
    expect(isControllable(automationOf([loopEvent({ source: "cadre" })]).loop!)).toBe(true);
    expect(isControllable(automationOf([loopEvent({ source: "vendor" })]).loop!)).toBe(false);
  });

  /**
   * **The safe direction.** A daemon older than the `source` field, or one that invents a third
   * source, must not have its loops offered a stop button that cannot work — a control that silently
   * does nothing is worse than no control.
   */
  it("treats a missing or unknown source as read-only", () => {
    expect(isControllable(automationOf([loopEvent({ source: undefined })]).loop!)).toBe(false);
    expect(isControllable(automationOf([loopEvent({ source: "relay" })]).loop!)).toBe(false);
  });
});
