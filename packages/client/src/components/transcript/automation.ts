/**
 * The standing automation of a session, read off the same transcript array the board reads.
 *
 * **A fold to the newest event, and nothing more.** A `loop` event is a *replacement* — the protocol
 * says the newest one is the whole state — so there is no reconciliation to do and no delta to
 * apply. That is the same bargain {@link agentBoard} makes for `plan`, and it is why this file is
 * fifteen lines of logic rather than a state machine: the state machine is in the daemon, where the
 * thing it governs actually lives.
 *
 * Scoped to the whole session rather than the current turn, for the reason the plan is: a loop set
 * two turns ago and still firing is *the* loop, so scoping it to this turn would blank the row
 * halfway through the work it is causing.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { elapsedParts } from "./elapsed.js";

/** One loop, coerced. Every field is untrusted wire data — see {@link automationOf}. */
export interface LoopRow {
  status: string;
  /** `cadre` means CADRE's engine owns it and the controls work. Anything else is read-only. */
  source: string;
  mode: string;
  /** The period, for `interval` mode. */
  everySeconds?: number;
  /** The agent's chosen delay, for `dynamic` mode. Absent until it has chosen one. */
  delaySeconds?: number;
  /** Model or user text. Render as text, never as markup. */
  prompt: string;
  fires: number;
  maxFires?: number;
  nextFireAt?: string;
  lastFireAt?: string;
  setBy?: string;
}

export interface Automation {
  /** `undefined` for "this session has no loop", which is not the same as a cleared one. */
  loop?: LoopRow;
}

/**
 * Whether a row's controls should do anything.
 *
 * `source` is the gate rather than a separate capability flag, and that holds *because* CADRE owns
 * the engine: a `vendor` row can only come from a mirrored session, which is read-only by
 * definition, so "who owns it" and "can I control it" are the same question. An unknown source is
 * treated as read-only, which is the safe direction — offering a stop button that cannot work is
 * worse than offering none.
 */
export function isControllable(row: LoopRow): boolean {
  return row.source === "cadre";
}

/** A loop nothing will ever fire again. Terminal states are a summary, not a control surface. */
export function isTerminal(row: LoopRow): boolean {
  return row.status === "cleared";
}

/**
 * Which translation key a cadence of `seconds` needs, and the numbers to put in it.
 *
 * **Not `formatElapsed`, and the render is why.** That one is built for an *elapsed span*, where
 * `4m 12s` is exactly right and every component carries information. A cadence is a round number
 * somebody chose, so the same function printed `every 1m 0s` for a one-minute loop and `every 300s`
 * before that — arithmetic rather than a period. This drops a zero component and keeps the existing
 * `session.round.duration*` keys, so there is still only one place that decides what `5m` looks
 * like.
 */
export type CadenceReadout =
  | { key: "session.automation.durationHoursOnly"; vars: { hours: number } }
  | { key: "session.round.durationHours"; vars: { hours: number; minutes: number } }
  | { key: "session.automation.durationMinutesOnly"; vars: { minutes: number } }
  | { key: "session.round.durationMinutes"; vars: { minutes: number; seconds: number } }
  | { key: "session.round.durationSeconds"; vars: { count: number } };

export function cadenceKey(seconds: number): CadenceReadout {
  const parts = elapsedParts(Math.max(0, seconds) * 1000);
  if (parts.unit === "hours") {
    return parts.minutes === 0
      ? { key: "session.automation.durationHoursOnly", vars: { hours: parts.hours } }
      : {
          key: "session.round.durationHours",
          vars: { hours: parts.hours, minutes: parts.minutes },
        };
  }
  if (parts.unit === "minutes") {
    return parts.seconds === 0
      ? { key: "session.automation.durationMinutesOnly", vars: { minutes: parts.minutes } }
      : {
          key: "session.round.durationMinutes",
          vars: { minutes: parts.minutes, seconds: parts.seconds },
        };
  }
  return { key: "session.round.durationSeconds", vars: { count: parts.seconds } };
}

const PROMPT_LIMIT = 200;

function text(value: unknown, limit = PROMPT_LIMIT): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const clean = String(value).replace(/\s+/gu, " ").trim();
  if (clean === "") return undefined;
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

/**
 * A non-negative integer, or `undefined`.
 *
 * `Number.isInteger` and not merely `isFinite`: a period of `1.5` seconds is not a period the daemon
 * can have meant, and rendering it would state a cadence with more precision than the engine has.
 */
function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

/**
 * The session's automation, or `{}` when there is none to draw.
 *
 * One forward pass, keeping the last well-formed `loop`. A malformed one is **ignored and the last
 * good one left standing** — the same rule the plan board follows, and for the same reason: coercing
 * it into a default would render as a state the daemon never reported, and "the loop is now
 * cleared" is a much worse thing to say wrongly than "nothing changed".
 */
export function automationOf(events: readonly SessionEventMsg[]): Automation {
  let loop: LoopRow | undefined;

  for (const event of events) {
    if (event.event.kind !== "loop") continue;
    const data = dataOf(event);
    const status = text(data.status, 40);
    const prompt = text(data.prompt);
    const schedule =
      typeof data.schedule === "object" && data.schedule !== null
        ? (data.schedule as Record<string, unknown>)
        : undefined;
    const mode = text(schedule?.mode, 40);
    // A row with no status, no prompt or no mode cannot be drawn at all, so it is not a row.
    if (status === undefined || prompt === undefined || mode === undefined) continue;
    const everySeconds = count(schedule?.everySeconds);
    const delaySeconds = count(schedule?.delaySeconds);
    // **Validated per mode**, which the first version was not — an independent review pointed out
    // that `{mode: "interval"}` with no period was accepted and *replaced* a perfectly good row with
    // one that could state no cadence at all. The protocol requires `everySeconds` for `interval`,
    // so an interval without one is malformed by definition, and an unrecognised mode cannot be
    // drawn either. Both now fall through to the same rule as any other malformed event: ignored,
    // last good row left standing.
    if (mode === "interval" && everySeconds === undefined) continue;
    if (mode !== "interval" && mode !== "dynamic") continue;
    loop = {
      status,
      // Absent `source` reads as `vendor`, i.e. read-only. A daemon that predates the field is not
      // one whose loops this client should offer to stop.
      source: text(data.source, 40) ?? "vendor",
      mode,
      everySeconds,
      delaySeconds,
      prompt,
      fires: count(data.fires) ?? 0,
      maxFires: count(data.maxFires),
      nextFireAt: text(data.nextFireAt, 40),
      lastFireAt: text(data.lastFireAt, 40),
      setBy: text(data.setBy, 80),
    };
  }

  return loop === undefined ? {} : { loop };
}
