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
import { isSubagentEvent } from "../../store/subagents.js";

/** The share of the context window at which the hint appears. */
export const LONG_CONVERSATION_RATIO = 0.6;

export interface ContextUsage {
  used: number;
  size: number;
  /** `used / size`, clamped to `[0, 1]`. */
  ratio: number;
}

/**
 * Whether a rebind changed what the context *is*: another vendor, adapter mode or model (whose window
 * may differ). A change of approval mode or terminal size leaves the reading standing.
 */
function changesTheContext(data: unknown): boolean {
  const { from, to } = (data ?? {}) as { from?: Record<string, unknown>; to?: Record<string, unknown> };
  if (from === undefined || to === undefined) return true;
  return from.vendor !== to.vendor || from.mode !== to.mode || from.model !== to.model;
}

/** Status phases that mean the context was compacted, so any earlier reading no longer holds. */
const COMPACTION_PHASES = new Set(["compacted", "compact_summary", "compact_boundary"]);

/**
 * The newest usable `usage_update`, or `undefined` when the session has reported none since its
 * context last changed shape.
 *
 * - A subagent's report is skipped: it runs in a context of its own and says nothing about this
 *   conversation's.
 * - A reading from before a rebind to another vendor, adapter mode or model (so maybe another
 *   window), or before a compaction, is not the context as it stands, so it is not returned: the
 *   next turn reports a fresh one.
 */
export function contextUsageOf(events: readonly SessionEventMsg[]): ContextUsage | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined || isSubagentEvent(event)) continue;
    const { kind } = event.event;
    if (kind === "binding_changed" && changesTheContext(event.event.data)) return undefined;
    if (kind === "status") {
      const phase = (event.event.data as { phase?: unknown } | undefined)?.phase;
      if (typeof phase === "string" && COMPACTION_PHASES.has(phase)) return undefined;
      continue;
    }
    if (kind !== "usage_update") continue;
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
