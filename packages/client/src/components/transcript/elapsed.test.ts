import { describe, expect, it } from "vitest";

import { elapsedParts, formatElapsed } from "./elapsed.js";

/** The `t` a component would pass, reduced to the two things these tests care about. */
const t = ((key: string, vars?: Record<string, unknown>) => {
  const suffix = key.slice("session.round.".length);
  if (suffix.startsWith("durationSeconds")) return `${String(vars?.["count"])}s`;
  if (suffix.startsWith("durationMinutes")) return `${String(vars?.["minutes"])}m ${String(vars?.["seconds"])}s`;
  if (suffix.startsWith("durationHours")) return `${String(vars?.["hours"])}h ${String(vars?.["minutes"])}m`;
  return key;
}) as unknown as Parameters<typeof formatElapsed>[1];

describe("elapsedParts", () => {
  it("counts whole seconds below a minute", () => {
    expect(elapsedParts(12_400)).toEqual({ unit: "seconds", seconds: 12, minutes: 0, hours: 0 });
  });

  it("splits minutes and seconds below an hour", () => {
    expect(elapsedParts(252_000)).toEqual({ unit: "minutes", seconds: 12, minutes: 4, hours: 0 });
  });

  it("splits hours and minutes above an hour, dropping the seconds", () => {
    expect(elapsedParts(7_500_000)).toEqual({ unit: "hours", seconds: 0, minutes: 5, hours: 2 });
  });

  it("keeps counting in hours past a day rather than inventing a day unit", () => {
    expect(elapsedParts(183_780_000)).toEqual({ unit: "hours", seconds: 0, minutes: 3, hours: 51 });
  });

  it("floors rather than rounds, so a duration never reads longer than it was", () => {
    // 59.9s must not become "1m 0s": a round that took under a minute has not taken a minute.
    expect(elapsedParts(59_900)).toEqual({ unit: "seconds", seconds: 59, minutes: 0, hours: 0 });
  });

  it("reports zero for a span that has not started moving", () => {
    expect(elapsedParts(0)).toEqual({ unit: "seconds", seconds: 0, minutes: 0, hours: 0 });
  });

  it("clamps a negative span to zero rather than printing a negative duration", () => {
    // Reachable: the stamps come from two clocks (a mirror's vendor stamp and the daemon's), and
    // `CadreThinkingData` records the same hazard for the same reason.
    expect(elapsedParts(-5_000)).toEqual({ unit: "seconds", seconds: 0, minutes: 0, hours: 0 });
  });

  it("rolls the minute over exactly at 60s", () => {
    expect(elapsedParts(60_000)).toEqual({ unit: "minutes", seconds: 0, minutes: 1, hours: 0 });
  });

  it("rolls the hour over exactly at 3600s", () => {
    expect(elapsedParts(3_600_000)).toEqual({ unit: "hours", seconds: 0, minutes: 0, hours: 1 });
  });
});

describe("formatElapsed", () => {
  it("asks for the unit the span landed in", () => {
    expect(formatElapsed(12_400, t)).toBe("12s");
    expect(formatElapsed(252_000, t)).toBe("4m 12s");
    expect(formatElapsed(7_500_000, t)).toBe("2h 5m");
  });
});

describe("elapsedMs", () => {
  it("is undefined when either end is missing or unparseable", async () => {
    const { elapsedMs } = await import("./elapsed.js");
    expect(elapsedMs(undefined, "2026-08-31T10:00:00.000Z")).toBeUndefined();
    expect(elapsedMs("2026-08-31T10:00:00.000Z", undefined)).toBeUndefined();
    expect(elapsedMs("not a date", "2026-08-31T10:00:00.000Z")).toBeUndefined();
  });

  it("is the span between two stamps", async () => {
    const { elapsedMs } = await import("./elapsed.js");
    expect(elapsedMs("2026-08-31T10:00:00.000Z", "2026-08-31T10:04:12.000Z")).toBe(252_000);
  });
});
