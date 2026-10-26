/**
 * The arithmetic behind the update download's progress line (#1477): how far, how fast, how long.
 *
 * Pure, and clocked by the caller, so that every case is a few numbers in and a few numbers out. The
 * host (`src-tauri/src/update.rs`) sends only byte counts — at most four times a second — and the
 * page times them itself; speed and time left are derived here.
 *
 * **Smoothed, because the raw numbers are useless on exactly the connections this exists for.** A
 * download crawling at 44 KB/s arrives in bursts, and a speed measured between two reports swings
 * between zero and several times the average; an estimate of time left computed from it jumps
 * between "1 min" and "40 min". An exponential moving average over a few seconds is steady enough to
 * read and still follows a real change in speed within one {@link SMOOTHING_MS}.
 */

/** How long it takes the speed to move about two thirds of the way to a new rate. */
export const SMOOTHING_MS = 4000;

/** Reports closer together than this are folded into the next one: too short to measure a rate. */
export const MIN_WINDOW_MS = 200;

/**
 * After this long without a report the caller should feed {@link advanceEstimate} the same byte
 * count again, so a stalled download shows its speed falling towards zero instead of freezing on the
 * last good figure.
 */
export const STALL_TICK_MS = 1000;

export type RateState = {
  /** When the last rate window closed, on the caller's clock (milliseconds). */
  readonly windowStart: number;
  /** Bytes downloaded at {@link windowStart}. */
  readonly windowBytes: number;
  /** The latest byte count seen, which may be ahead of `windowBytes`. */
  readonly downloaded: number;
  /** The total, or `null` when the server sent no `Content-Length`. */
  readonly total: number | null;
  /** Smoothed bytes per second, or `null` until a whole window has been measured. */
  readonly bytesPerSecond: number | null;
};

/** The state at the moment the download starts. */
export function startEstimate(now: number): RateState {
  return { windowStart: now, windowBytes: 0, downloaded: 0, total: null, bytesPerSecond: null };
}

/** Fold one report — or one stall tick, which repeats the last byte count — into the estimate. */
export function advanceEstimate(
  state: RateState,
  downloaded: number,
  total: number | null,
  now: number,
): RateState {
  // Never backwards: a retry starts from a fresh state, so a smaller count is a late report.
  const bytes = Math.max(state.downloaded, downloaded);
  const known = total !== null && Number.isFinite(total) && total > 0 ? total : null;
  const elapsed = now - state.windowStart;
  if (elapsed < MIN_WINDOW_MS) return { ...state, downloaded: bytes, total: known };
  const instant = ((bytes - state.windowBytes) / elapsed) * 1000;
  const weight = 1 - Math.exp(-elapsed / SMOOTHING_MS);
  const smoothed = state.bytesPerSecond === null ? instant : state.bytesPerSecond + weight * (instant - state.bytesPerSecond);
  return { windowStart: now, windowBytes: bytes, downloaded: bytes, total: known, bytesPerSecond: smoothed };
}

/** What the progress line shows. Every `null` is rendered as "unknown", never as zero. */
export type DownloadEstimate = {
  readonly downloaded: number;
  readonly total: number | null;
  /** 0 to 1, or `null` with no total — the bar is then indeterminate rather than stuck at nothing. */
  readonly fraction: number | null;
  readonly bytesPerSecond: number | null;
  readonly secondsLeft: number | null;
};

/**
 * Below this a download is treated as stalled for the purposes of time left. Dividing the remaining
 * 39 MB by a speed that has decayed to a few bytes a second would print "about 300 h", which says
 * nothing a reader can use; "unknown" is honest.
 */
export const STALLED_BYTES_PER_SECOND = 512;

export function describeEstimate(state: RateState): DownloadEstimate {
  const { downloaded, total, bytesPerSecond } = state;
  const shown = total === null ? downloaded : Math.min(downloaded, total);
  const fraction = total === null ? null : shown / total;
  const secondsLeft = total === null || bytesPerSecond === null || bytesPerSecond < STALLED_BYTES_PER_SECOND
    ? null
    : Math.max(0, (total - shown) / bytesPerSecond);
  return { downloaded: shown, total, fraction, bytesPerSecond, secondsLeft };
}

/** Which sentence says the time left, and with what numbers. Kept here so the rounding is tested. */
export type EtaMessage =
  | { key: "etaSeconds"; params: { seconds: number } }
  | { key: "etaMinutes"; params: { minutes: number } }
  | { key: "etaHours"; params: { hours: number; minutes: number } };

/**
 * Rounded *up*: "1 min left" for 61 seconds would promise a finish that is not coming. Seconds are
 * shown in fives below a minute, because a count that changes on every report reads as noise.
 */
export function etaMessage(seconds: number): EtaMessage {
  const whole = Math.max(1, Math.ceil(seconds));
  if (whole < 60) return { key: "etaSeconds", params: { seconds: Math.min(60, Math.ceil(whole / 5) * 5) } };
  const minutes = Math.ceil(whole / 60);
  if (minutes < 60) return { key: "etaMinutes", params: { minutes } };
  return { key: "etaHours", params: { hours: Math.floor(minutes / 60), minutes: minutes % 60 } };
}
