/**
 * "Open" on a delegation's tool row (`Agent`, `Task`, `spawn_agent`): opens the child's own
 * transcript in a tab beside the chat.
 *
 * The owner's bug (#1035) was that this row had no way in at all: it is an ordinary tool row, and
 * the only door to a subagent was the collapsed board above the composer. The child is found the way
 * every other subagent surface finds it (`useSessionSubagents`, keyed on this call's id), and the
 * action is drawn only once the roster holds that child, so it never offers a tab that cannot open.
 *
 * Registered as a tool-row extension (`toolRowSlots.tsx`): it matches `kind: "agent"` and draws in
 * the header-actions slot, outside the row's toggle, so a click opens the tab without folding the row.
 */
import { PanelRight } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { useOpenSubagentInPanel, useSessionSubagents } from "../../hooks/useSessionSubagents.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import type { ToolCallView, ToolRowExtension } from "./toolRowSlots.js";
import { useTranscriptSessionId } from "./transcriptSession.js";
import { Tooltip } from "../ui/tooltip.js";

export function SubagentOpenAction({ call }: { call: ToolCallView }) {
  const sessionId = useTranscriptSessionId();
  const toolCallId = call.toolCallId;
  if (sessionId === undefined || toolCallId === undefined) return null;
  return <Resolved parentSessionId={sessionId} toolCallId={toolCallId} />;
}

/** The extension itself. `matches` is cheap: the lookup happens only for a delegation's row. */
export const SUBAGENT_TOOL_ROW: ToolRowExtension = {
  id: "subagent-open",
  matches: (call) => call.kind === "agent" && call.toolCallId !== undefined,
  HeaderActions: SubagentOpenAction,
};

function Resolved({ parentSessionId, toolCallId }: { parentSessionId: string; toolCallId: string }) {
  const t = useT();
  const runs = useSessionSubagents(parentSessionId);
  const open = useOpenSubagentInPanel(parentSessionId);
  const run = runs.find((candidate) => candidate.toolCallId === toolCallId);
  const childId = run?.sessionId;
  if (run === undefined || childId === undefined) return null;
  const label = truncateForTooltip(t("session.subagents.openInPanelAria", { title: run.description }));
  return (
    <Tooltip label={label}><button
      type="button"
      data-testid="tool-subagent-open"
      data-session-id={childId}
      onClick={() => open(childId)}
      className={`flex shrink-0 items-center rounded-sm text-muted-foreground hover:text-foreground ${HIT_TARGET_24} ${FOCUS_RING}`}
    >
      <PanelRight role="presentation" className="size-3.5" />
      <span className="sr-only">{label}</span>
    </button></Tooltip>
  );
}
