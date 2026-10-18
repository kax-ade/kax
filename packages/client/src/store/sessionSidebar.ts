/**
 * The session column's width bounds, in CSS pixels.
 *
 * 308 is the width the column had while it was fixed, so an install that never drags the edge looks
 * exactly as it did. The floor keeps a row's title, machine badge and status mark on one line; the
 * ceiling stops the column eating the chat it is there to pick, on a window the size of a laptop's.
 */
export const SESSION_SIDEBAR_DEFAULT_WIDTH = 308;
export const SESSION_SIDEBAR_MIN_WIDTH = 240;
export const SESSION_SIDEBAR_MAX_WIDTH = 560;

/**
 * A width the column can take: rounded to a whole pixel and held inside the bounds.
 *
 * Used on the way in from storage as well as on every drag, so a hand-edited or future document
 * cannot lay the column out at a width this build would never have produced. Anything that is not a
 * finite number takes the default.
 */
export function clampSessionSidebarWidth(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return SESSION_SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SESSION_SIDEBAR_MAX_WIDTH, Math.max(SESSION_SIDEBAR_MIN_WIDTH, Math.round(value)));
}
