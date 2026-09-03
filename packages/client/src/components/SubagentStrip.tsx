import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bot } from "lucide-react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { subagentsOf } from "../store/subagents.js";
import { openSubagent } from "./openSubagent.js";
import { sessionTitle } from "./session-list.js";
import { agentBoard, joinSubagents } from "./transcript/board.js";

/** Product names, untranslated - see `SessionPanel`'s copy of the same table. */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * The agent's own subagents that are still running, directly under the agent board
 * (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.5).
 *
 * Each row is a child *session* discovery adopted from `<session>/subagents/agent-*.jsonl` (Claude)
 * or a `thread_source: "subagent"` rollout (Codex), so a row opens a transcript of its own beside
 * this chat. Which of them are *running* is the parent's own account: no probe knows a subagent, so
 * the answer is whether the spawn call the board drew has returned (`joinSubagents`), and the board
 * above and this strip therefore cannot disagree.
 *
 * Renders nothing when no child is running - a finished delegation is the previewer's list's to
 * show. Shown inside a child's own pane too: a subagent of a subagent is real.
 */
export function SubagentStrip({
  sessionId,
  events,
  onOpen = openSubagent,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  onOpen?: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  const children = useSessionState(useShallow((s) => subagentsOf(s.sessions.values(), sessionId)));
  const transcripts = useSessionState((s) => s.transcripts);
  // Same memo bargain as `AgentBoard`: `insertBySeq` returns the same array when nothing changed.
  const board = useMemo(() => agentBoard(events), [events]);
  const running = useMemo(
    () => joinSubagents(board, children).filter((entry) => entry.running).map((entry) => entry.child),
    [board, children],
  );

  if (running.length === 0) return null;

  return (
    <div
      data-testid="subagent-strip"
      aria-label={t("session.subagents.aria")}
      className="mx-2 mb-1 rounded-md border border-border text-xs"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-muted-foreground">
        <Bot aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{t("session.subagents.running", { count: running.length })}</span>
      </div>
      <ul role="list" className="border-t border-border px-2 py-1">
        {running.map((child) => (
          <SubagentRow key={child.sessionId} child={child} title={sessionTitle(child, transcripts)} onOpen={onOpen} />
        ))}
      </ul>
    </div>
  );
}

function SubagentRow({
  child,
  title,
  onOpen,
}: {
  child: SessionSummary;
  title: string;
  onOpen: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        data-testid="subagent-row"
        data-session-id={child.sessionId}
        onClick={() => void onOpen(child.sessionId)}
        className="flex w-full items-center gap-2 py-0.5 text-left hover:text-foreground"
        title={t("session.subagents.open", { title })}
      >
        <span className="shrink-0 text-muted-foreground">{VENDOR_LABELS[child.vendor] ?? child.vendor}</span>
        <span className="truncate">{title}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">{t("session.subagents.statusRunning")}</span>
      </button>
    </li>
  );
}
