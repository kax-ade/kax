import { useState } from "react";
import { ChevronDown, ChevronUp, FileDiff as FileDiffIcon } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useOptionalSessionState } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING_INSET } from "../ui/focus.js";
import { displayPath, splitDisplayPath, type SessionEdits, type TurnEdits } from "../../diff/fileEdits.js";
import type { Round } from "../transcript/rounds.js";
import type { TurnSummarySectionProps } from "../transcript/TurnSummary.js";
import { openReview } from "../openReview.js";
import { DiffCounts } from "./DiffCounts.js";
import { useSessionEdits } from "./useSessionEdits.js";

/** More files than this start folded behind "Show N files". */
const OPEN_UP_TO = 6;

/**
 * "Edited N files +a −b" at the end of a turn that changed files: a Review button that opens the
 * turn's diff in the right panel, and one row per file that opens it scrolled to that file.
 *
 * The turn card section of `TurnSummary` (order 10). Waits for the round to end: a file list that
 * grows under the reader while the agent works is the tool rows' job, and a card saying "Edited 1
 * file" mid-turn would be a wrong summary of the turn.
 *
 * **No Undo.** Codex's card has one; reverting a turn safely needs the files' state before the turn,
 * which the transcript does not carry (an `Edit` records strings, not the file), so an Undo here
 * would be a guess applied to someone's working tree. Left for a design that snapshots first.
 */
export function TurnEditsCard({ round, sessionId, running }: TurnSummarySectionProps) {
  const edits = useSessionEdits(sessionId);
  if (running) return null;
  const turn = turnOfRound(edits, round);
  if (!turn) return null;
  return <Card sessionId={sessionId} turn={turn} />;
}

/**
 * The round's own turn: by its prompt's position in the events when it has a prompt, which holds
 * however much of the round the transcript window has mounted, and otherwise (agent output before
 * any prompt, or a round whose prompt is above the window) by any tool call it has on screen.
 */
export function turnOfRound(edits: SessionEdits, round: Pick<Round, "promptEventIndex" | "toolCallIds">): TurnEdits | undefined {
  if (round.promptEventIndex !== undefined) return edits.turnByPromptIndex.get(round.promptEventIndex);
  for (const id of round.toolCallIds) {
    const turn = edits.turnByToolCall.get(id);
    if (turn) return turn;
  }
  return undefined;
}

function Card({ sessionId, turn }: { sessionId: string; turn: TurnEdits }) {
  const t = useT();
  const cwd = useOptionalSessionState((s) => s.sessions.get(sessionId)?.cwd, undefined);
  const [open, setOpen] = useState(turn.files.length <= OPEN_UP_TO);
  const scope = { kind: "turn", key: turn.key } as const;
  const count = turn.files.length;
  return (
    <section
      data-turn-summary-section="edits"
      data-turn-edits={turn.key}
      aria-label={t("session.review.card.aria", { count })}
      className="overflow-hidden rounded-md border border-border bg-card text-sm"
    >
      <div className="flex items-center gap-3 px-3 py-2">
        <FileDiffIcon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="font-medium">{t("session.review.card.title", { count })}</div>
          <DiffCounts added={turn.added} removed={turn.removed} />
        </div>
        <Button variant="outline" size="xs" onClick={() => void openReview(sessionId, scope)} data-turn-edits-review="">
          {t("session.review.card.review")}
        </Button>
      </div>
      {open && (
        <ul className="border-t border-divider py-1">
          {turn.files.map((file) => {
            const { dir, name } = splitDisplayPath(displayPath(file.path, cwd));
            return (
              <li key={file.path}>
                <button
                  type="button"
                  title={file.path}
                  onClick={() => void openReview(sessionId, scope, file.path)}
                  data-turn-edits-file={file.path}
                  className={cn("flex w-full items-center gap-2 px-3 py-1 text-left text-xs hover:bg-accent", FOCUS_RING_INSET)}
                >
                  <span className="min-w-0 flex-1 truncate font-mono">
                    <span className="text-muted-foreground">{dir}</span>
                    <span>{name}</span>
                  </span>
                  {file.change === "added" && <span className="shrink-0 text-ok">{t("session.review.added")}</span>}
                  {file.change === "deleted" && <span className="shrink-0 text-destructive">{t("session.review.deleted")}</span>}
                  {file.binary ? (
                    <span className="shrink-0 text-muted-foreground">{t("session.review.card.binary")}</span>
                  ) : (
                    <DiffCounts added={file.added} removed={file.removed} className="shrink-0" />
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        data-turn-edits-toggle=""
        className={cn(
          "flex w-full items-center gap-1 border-t border-divider px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
          FOCUS_RING_INSET,
        )}
      >
        {open ? t("session.review.card.collapse") : t("session.review.card.expand", { count })}
        {open ? <ChevronUp aria-hidden className="h-3.5 w-3.5" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
      </button>
    </section>
  );
}
