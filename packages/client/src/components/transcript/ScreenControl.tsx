/**
 * "Using this machine's screen": shown while a computer-use call is in flight (`crates/cadred/src/
 * computer_use.rs`), so the person at the machine knows the pointer and keyboard may not be theirs
 * for the moment. The driver draws its own cursor on the screen being driven; this is the same
 * fact on the screen the person is reading the chat on, which may be another machine's.
 *
 * Read off the transcript the client already holds: a computer-use tool call with no result yet.
 * A turn that ended is a turn whose calls are over, whatever reached the transcript, so the end of
 * a turn clears it -- a chat cut off mid-call must not claim the screen for ever.
 */

import type { SessionEventMsg } from "@cadre/protocol";
import { useMemo } from "react";
import { useT } from "../../i18n/index.js";
import { isSubagentEvent } from "../../store/subagents.js";

/** The prefix of every tool the daemon's computer-use server (`cua`) gives a session. */
export const COMPUTER_USE_PREFIX = "mcp__cua__";

/** The tool name (`click`) of the newest computer-use call still in flight, or `undefined`. */
export function screenInUse(events: readonly SessionEventMsg[]): string | undefined {
  const open = new Map<string, string>();
  for (const event of events) {
    if (isSubagentEvent(event)) continue;
    const { kind } = event.event;
    const data = event.event.data as Record<string, unknown> | undefined;
    if (kind === "tool_call") {
      const name = data?.name;
      const id = data?.toolCallId;
      if (typeof name === "string" && typeof id === "string" && name.startsWith(COMPUTER_USE_PREFIX)) {
        open.set(id, name.slice(COMPUTER_USE_PREFIX.length));
      }
    } else if (kind === "tool_result") {
      const id = data?.toolCallId;
      if (typeof id === "string") open.delete(id);
    } else if (kind === "state_update" && data?.state === "idle") {
      open.clear();
    }
  }
  return [...open.values()].at(-1);
}

export function ScreenControl({ events }: { events: readonly SessionEventMsg[] }) {
  const t = useT();
  const tool = useMemo(() => screenInUse(events), [events]);
  if (tool === undefined) return null;
  return (
    <div role="status" className="flex w-full max-w-full items-center gap-2 px-1 text-xs text-muted-foreground" data-testid="screen-control">
      <span aria-hidden className="size-1.5 shrink-0 animate-pulse rounded-full bg-warn motion-reduce:animate-none" />
      <span className="truncate">{t("session.screenControl.active", { tool })}</span>
    </div>
  );
}
