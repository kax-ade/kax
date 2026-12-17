/** The choices Settings offers, in minutes. `0` is off. */
export const STALL_MINUTES_OPTIONS = [0, 2, 5, 10, 15, 30, 60] as const;

/** Ten minutes: longer than an ordinary test run or build, far shorter than the forty in #1396. */
export const DEFAULT_STALL_MINUTES = 10;

/** Validated rather than trusted: the settings document is a file a person can edit. */
export function isStallMinutes(value: unknown): value is number {
  return typeof value === "number" && (STALL_MINUTES_OPTIONS as readonly number[]).includes(value);
}

/** Whole minutes of `ms`, never below one - the notice only speaks once a minute has passed. */
export function stalledMinutes(ms: number): number {
  return Math.max(1, Math.floor(ms / 60_000));
}

/** How long to wait for the daemon to say what it did with the continue prompt before giving up. */
export const CONTINUE_WAIT_MS = 30_000;
