/**
 * When to suggest starting a new conversation (#1383).
 *
 * Read off the session's newest `usage_update` — how much of the model's context window the
 * conversation now fills, which both engines report after every turn. **Occupancy rather than a
 * message count or a transcript size**: the conversation behind #1383 had a 34 MB transcript, but a
 * file's size counts tool output the model may never have re-read, while occupancy is what the model
 * is actually carrying. Long contexts are where instructions given early (a reply language, a
 * project rule) start to be followed less reliably, so this is the point to say so.
 */

import type { SessionEventMsg } from "@cadre/protocol";

/** The share of the context window at which the hint appears. */
export const LONG_CONVERSATION_RATIO = 0.6;

export interface ContextUsage {
  used: number;
  size: number;
  /** `used / size`, clamped to `[0, 1]`. */
  ratio: number;
}

/** The newest usable `usage_update`, or `undefined` when the session has reported none. */
export function contextUsageOf(events: readonly SessionEventMsg[]): ContextUsage | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || event.event.kind !== "usage_update") continue;
    const data = event.event.data as { used?: unknown; size?: unknown } | undefined;
    const used = data?.used;
    const size = data?.size;
    if (typeof used !== "number" || typeof size !== "number" || !Number.isFinite(used) || !(size > 0)) continue;
    return { used, size, ratio: Math.min(1, Math.max(0, used / size)) };
  }
  return undefined;
}

/** Whether the conversation is long enough to suggest a new one. */
export function isLongConversation(usage: ContextUsage | undefined): usage is ContextUsage {
  return usage !== undefined && usage.ratio >= LONG_CONVERSATION_RATIO;
}
