/**
 * How long a round took, as words.
 *
 * # Why `now` (and `t`) are parameters
 *
 * The same reasoning `formatLeaseRemaining` records in `components/turn.ts`, and it is worth
 * repeating because both halves bite:
 *
 * - **The caller owns the tick.** A running round's readout has to advance, and a module that read
 *   the clock itself could not be tested at the boundaries that matter — the minute rolling over,
 *   the hour rolling over, a span that has not started.
 * - **`t` is called per render, not at module scope.** A string resolved when this module loads is
 *   frozen in whatever language was active then, which for the default English catalog is *always*.
 *
 * # Why the arithmetic is separate from the words
 *
 * {@link elapsedParts} is where every rollover and every clamp lives, and it returns numbers. That
 * is what lets the unit boundaries be pinned by a test that says nothing about phrasing, so an
 * editorial change to the catalog cannot quietly move 59.9 seconds into the minutes branch.
 */

import type { TFunction } from "i18next";

/** Which unit a span is read in, and the numbers that unit needs. */
export interface ElapsedParts {
  unit: "seconds" | "minutes" | "hours";
  hours: number;
  minutes: number;
  seconds: number;
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/**
 * A span in milliseconds, split into the unit a reader should see it in.
 *
 * **Floored, never rounded.** 59.9 seconds must read as `59s` rather than `1m 0s`: a round that
 * took under a minute has not taken a minute, and rounding up is the one direction in which a
 * duration can claim more work than happened.
 *
 * **Clamped at zero**, and that is not defensive dressing. The two stamps can come from two clocks —
 * a mirrored transcript carries the *vendor's* instant (issue #455) while a CADRE-spawned session
 * carries the daemon's — so a negative span is reachable without anything being broken.
 * `CadreThinkingData` records the same hazard and answers it by omitting a duration it cannot make
 * sense of; here there is a sensible floor, so the floor is the better answer.
 *
 * **No day unit above 24 hours.** A session left attached over a weekend reads `51h 3m`, which is
 * unambiguous; `2d 3h` would need a calendar rule (is a day 24 hours across a DST boundary?) to
 * answer a question nobody asked of a round.
 */
export function elapsedParts(ms: number): ElapsedParts {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  if (total < MINUTE) {
    return { unit: "seconds", hours: 0, minutes: 0, seconds: Math.floor(total / SECOND) };
  }
  if (total < HOUR) {
    return {
      unit: "minutes",
      hours: 0,
      minutes: Math.floor(total / MINUTE),
      seconds: Math.floor((total % MINUTE) / SECOND),
    };
  }
  return {
    unit: "hours",
    hours: Math.floor(total / HOUR),
    // Seconds are dropped rather than carried: at this scale they are noise, and a three-part
    // readout is longer than the row it has to fit on.
    minutes: Math.floor((total % HOUR) / MINUTE),
    seconds: 0,
  };
}

/** The span as one translated string — `12s`, `4m 12s`, `2h 5m`. */
export function formatElapsed(ms: number, t: TFunction): string {
  const parts = elapsedParts(ms);
  switch (parts.unit) {
    case "seconds":
      return t("session.round.durationSeconds", { count: parts.seconds });
    case "minutes":
      return t("session.round.durationMinutes", { minutes: parts.minutes, seconds: parts.seconds });
    case "hours":
      return t("session.round.durationHours", { hours: parts.hours, minutes: parts.minutes });
  }
}

/**
 * The span between two ISO stamps, or `undefined` when there is no span to state.
 *
 * Unparseable rather than absent is its own case and reaches this: `at` is carried in
 * `metadata.custom` by the converter, and a version-skewed emitter (or a fixture) can put a
 * placeholder there. `NaN` through {@link elapsedParts} would clamp to `0s`, which is a *claim* —
 * "this round was instant" — where saying nothing is the truth.
 */
export function elapsedMs(from: string | undefined, to: string | undefined): number | undefined {
  if (from === undefined || to === undefined) return undefined;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (Number.isNaN(start) || Number.isNaN(end)) return undefined;
  return end - start;
}
