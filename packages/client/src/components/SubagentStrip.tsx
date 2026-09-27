import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { Bot, Terminal } from "lucide-react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { subagentsOf } from "../store/subagents.js";
import { openShell, openSubagent } from "./openSubagent.js";
import { sessionTitle } from "./session-list.js";
import { agentBoard, joinSubagents, type ShellRow } from "./transcript/board.js";
import { truncateForTooltip } from "../lib/tooltip.js";

/** Product names, untranslated - see `SessionPanel`'s copy of the same table. */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * The agent's own work that is still running - its subagents and its background shells - directly
 * under the agent board (`docs/superpowers/specs/2026-09-03-native-subagents-design.md` §2.5,
 * `2026-09-07-claude-shells-design.md` §2.6).
 *
 * A subagent row is a child *session* discovery adopted from `<session>/subagents/agent-*.jsonl`
 * (Claude) or a `thread_source: "subagent"` rollout (Codex), so it opens a transcript of its own
 * beside this chat. Which of them are *running* is the parent's own account: no probe knows a
 * subagent, so the answer is whether the spawn call the board drew has returned (`joinSubagents`),
 * and the board above and this strip therefore cannot disagree. A shell row is a `Bash` call whose
 * result named a background task and whose notification has not come; it opens the command's
 * output beside the chat.
 *
 * Renders nothing when nothing is running - a finished delegation is the previewer's list's to
 * show, and a finished shell is the board's. Shown inside a child's own pane too: a subagent of a
 * subagent is real, and so is its shell.
 */
export function SubagentStrip({
  sessionId,
  events,
  onOpen = openSubagent,
  onOpenShell = openShell,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  onOpen?: (sessionId: string) => void | Promise<void>;
  onOpenShell?: (sessionId: string, taskId: string) => void | Promise<void>;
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
  const shells = board.shells.filter((row) => row.status === "running");

  if (running.length === 0 && shells.length === 0) return null;

  const summary = [
    running.length === 0 ? undefined : t("session.subagents.running", { count: running.length }),
    shells.length === 0 ? undefined : t("session.shells.running", { count: shells.length }),
  ]
    .filter((part) => part !== undefined)
    .join(" · ");

  return (
    <div
      data-testid="subagent-strip"
      aria-label={t("session.subagents.aria")}
      className="mx-2 mb-1 rounded-md border border-border text-xs"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-muted-foreground">
        {running.length > 0 ? <Bot aria-hidden className="size-3.5 shrink-0" /> : <Terminal aria-hidden className="size-3.5 shrink-0" />}
        <span className="truncate">{summary}</span>
      </div>
      <ul role="list" className="border-t border-border px-2 py-1">
        {running.map((child) => (
          <SubagentRow key={child.sessionId} child={child} title={sessionTitle(child, transcripts)} onOpen={onOpen} />
        ))}
        {shells.map((row) => (
          <ShellStripRow key={row.toolCallId} sessionId={sessionId} row={row} onOpen={onOpenShell} />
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
        title={truncateForTooltip(t("session.subagents.open", { title }))}
      >
        <span className="shrink-0 text-muted-foreground">{VENDOR_LABELS[child.vendor] ?? child.vendor}</span>
        <span className="truncate">{title}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">{t("session.subagents.statusRunning")}</span>
      </button>
    </li>
  );
}

function ShellStripRow({
  sessionId,
  row,
  onOpen,
}: {
  sessionId: string;
  row: ShellRow;
  onOpen: (sessionId: string, taskId: string) => void | Promise<void>;
}) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        data-testid="shell-row"
        data-task-id={row.taskId}
        onClick={() => void onOpen(sessionId, row.taskId)}
        className="flex w-full items-center gap-2 py-0.5 text-left hover:text-foreground"
        title={truncateForTooltip(t("session.shells.open", { title: row.label }))}
      >
        <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        {/* `input.description`, else the command's first line — model output, rendered as text. */}
        <span className="truncate">{row.label}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">{t("session.shells.statusRunning")}</span>
      </button>
    </li>
  );
}
