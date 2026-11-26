import { useMemo, useState } from "react";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { ChevronDown, ChevronRight, ChevronUp, FileDiff as FileDiffIcon, Folder, GitBranch, GitFork } from "lucide-react";
import { gitCheckoutBadge } from "#bundled-plugins/chatPreviews";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useOptionalSessionState } from "../../react/context.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING_INSET } from "../ui/focus.js";
import { splitDisplayPath, type FileDiff, type SessionEdits, type TurnEdits } from "../../diff/fileEdits.js";
import { scopeTurnFiles, type Checkout, type ScopedFile } from "../../diff/editScope.js";
import { useMachinePlugin } from "../../plugins/useMachinePlugin.js";
import { useIgnoredPaths } from "../../diff/useIgnoredPaths.js";
import type { Round } from "../transcript/rounds.js";
import type { TurnSummarySectionProps } from "../transcript/TurnSummary.js";
import { openReview } from "../openReview.js";
import { DiffCounts } from "./DiffCounts.js";
import { DiffBlock } from "./DiffBlock.js";
import { Tooltip } from "../ui/tooltip.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { useSessionEdits } from "./useSessionEdits.js";

const VISIBLE_FILES = 3;

/**
 * "Edited N files +a −b" at the end of a turn that changed files: a View changes button that opens the
 * turn's diff in the right panel, and one row per file that opens it scrolled to that file.
 *
 * The header and the open list are the **workspace** - the session's folder and its project's
 * worktrees, each path relative to its own checkout - and a folded row under it holds the rest,
 * temp files marked as such (see `diff/editScope.ts`). The Review still shows every file.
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
  const session = useOptionalSessionState((s) => s.sessions.get(sessionId), undefined);
  const git = useMachinePlugin(session?.machineId, "cadre.git-panel") !== undefined;
  const projects = useOptionalSessionState((s) => s.projects, NO_PROJECTS);
  const worktrees = useOptionalSessionState((s) => s.worktrees, NO_WORKTREES);
  const context = useMemo(() => ({
    ...(session?.cwd ? { cwd: session.cwd } : {}),
    ...(session?.repoRoot ? { repoRoot: session.repoRoot } : {}),
    ...(session?.projectId ? { projectId: session.projectId } : {}),
    projects: [...projects.values()].filter((project) => project.machineId === session?.machineId),
    worktrees,
  }), [session?.cwd, session?.repoRoot, session?.projectId, session?.machineId, projects, worktrees]);
  // Which checkouts the turn touched, then which of their files their VCS ignores: those fold into
  // "Other files" with the ones outside the workspace (owner, 2026-10-21).
  const touched = useMemo(() => scopeTurnFiles(turn.files, context).checkouts, [turn.files, context]);
  const isIgnored = useIgnoredPaths(session?.machineId, touched);
  const scope = useMemo(() => scopeTurnFiles(turn.files, { ...context, isIgnored }), [turn.files, context, isIgnored]);
  /*
    A turn that touched nothing in the workspace is still a turn that edited files - a scratch
    script is all some turns write - so its outside files are the list rather than a folded row
    under an "Edited 0 files" header.
  */
  const allOutside = scope.workspace.length === 0;
  const grouped = !allOutside && scope.checkouts.length > 1;
  const listed = grouped
    ? scope.checkouts.flatMap((checkout) => orderFiles(scope.workspace.filter((entry) => entry.checkout === checkout)))
    : orderFiles(allOutside ? scope.outside : scope.workspace);
  const folded = allOutside ? [] : orderFiles(scope.outside);
  const [open, setOpen] = useState(false);
  const first = listed.slice(0, VISIBLE_FILES);
  const more = listed.slice(VISIBLE_FILES);
  const [outsideOpen, setOutsideOpen] = useState(false);
  const review = { kind: "turn", key: turn.key } as const;
  const count = listed.length;
  const totals = listed.reduce((sum, { file }) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), { added: 0, removed: 0 });
  const only = scope.checkouts.length === 1 ? scope.checkouts[0] : undefined;
  const row = (entry: ScopedFile) => <FileRow key={entry.file.path} entry={entry} sessionId={sessionId} scope={review} git={git} />;
  const renderFiles = (files: ScopedFile[], continued?: ScopedFile["checkout"]) => grouped
    ? scope.checkouts.map((checkout) => {
        const entries = files.filter((entry) => entry.checkout === checkout);
        if (entries.length === 0) return null;
        return (
          <li key={checkout.root} data-turn-edits-group={checkout !== continued ? checkout.name : undefined}>
            {checkout !== continued && (
              <div className="group/checkout-title px-3 pt-1" data-checkout-title=""><CheckoutBadge checkout={checkout} git={git} /></div>
            )}
            <ul aria-label={checkout.name}>{entries.map(row)}</ul>
          </li>
        );
      })
    : files.map(row);
  return (
    <section
      data-turn-summary-section="edits"
      data-turn-edits={turn.key}
      aria-label={t("session.review.card.aria", { count })}
      className="overflow-hidden rounded-md border border-border bg-card text-sm"
    >
      <div className="group/checkout-title flex items-center gap-3 px-3 py-2" data-checkout-title="">
        <FileDiffIcon aria-hidden className="h-4 w-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 font-medium">{t("session.review.card.title", { count })}</span>
            {only && <CheckoutBadge checkout={only} git={git} />}
          </div>
          <DiffCounts added={totals.added} removed={totals.removed} />
        </div>
        <Button variant="outline" size="xs" onClick={() => void openReview(sessionId, review)} data-turn-edits-review="">
          {t("session.review.card.review")}
        </Button>
      </div>
      <ul className="border-t border-divider pt-1">{renderFiles(first)}</ul>
      {more.length > 0 && (
        <>
          <DisclosureBody open={open}>
            <ul>{renderFiles(more, first.at(-1)?.checkout)}</ul>
          </DisclosureBody>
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
            {open ? t("session.review.card.collapse") : t("session.review.card.expand", { count: more.length })}
            {open ? <ChevronUp aria-hidden className="h-3.5 w-3.5" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
          </button>
        </>
      )}
      {folded.length > 0 && (
        <div className="border-t border-divider" data-turn-edits-outside={folded.length}>
          <button
            type="button"
            aria-expanded={outsideOpen}
            onClick={() => setOutsideOpen((value) => !value)}
            data-turn-edits-outside-toggle=""
            className={cn(
              "flex w-full items-center gap-1 px-3 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground",
              FOCUS_RING_INSET,
            )}
          >
            {outsideOpen ? <ChevronDown aria-hidden className="h-3.5 w-3.5" /> : <ChevronRight aria-hidden className="h-3.5 w-3.5" />}
            {t("session.review.card.outside", { count: folded.length })}
          </button>
          <DisclosureBody open={outsideOpen}><ul className="pb-1">{folded.map(row)}</ul></DisclosureBody>
        </div>
      )}
    </section>
  );
}

function CheckoutBadge({ checkout, git }: { checkout: Checkout; git: boolean }) {
  const t = useT();
  const badge = git ? gitCheckoutBadge(checkout.name, checkout.git) : undefined;
  const kind = badge?.kind ?? "folder";
  const name = badge?.name ?? checkout.name;
  const label = t(`session.review.card.location.${kind}`, { name });
  const [Icon, color] = kind === "branch" ? [GitBranch, "text-sky-600 dark:text-sky-400"] :
    kind === "worktree" ? [GitFork, "text-violet-600 dark:text-violet-400"] :
      [Folder, "text-amber-700 dark:text-amber-400"];
  return (
    <Tooltip label={label} dismissOnPointerLeave
      anchorClassName="min-w-0 pointer-events-none opacity-0 group-hover/checkout-title:pointer-events-auto group-hover/checkout-title:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100"
      className="text-sm" render={() => (
      <div className="[overflow-wrap:anywhere]">
        <div className="font-medium text-foreground" data-checkout-name="">{label}</div>
        {badge?.detail && <div data-checkout-branch="">{t("session.review.card.location.branch", { name: badge.detail })}</div>}
        <div className="text-muted-foreground">{checkout.root}</div>
      </div>
    )}>
      <span tabIndex={0} aria-label={label} data-turn-edits-checkout={kind}
        className={cn("inline-flex min-w-0 items-center rounded-sm p-0.5 text-xs text-foreground", FOCUS_RING_INSET)}>
        <Icon aria-hidden className={cn("size-3.5 shrink-0", color)} />
        {badge && <span className="truncate pl-1.5">{badge.detail ?? badge.name}</span>}
      </span>
    </Tooltip>
  );
}

/** ChatGPT's file card uses stable path order, independent of tool completion timing. */
function orderFiles(files: readonly ScopedFile[]): ScopedFile[] {
  return [...files].sort((a, b) => a.display.localeCompare(b.display, "en", { sensitivity: "base" }));
}

const NO_PROJECTS: ReadonlyMap<string, ProjectInfo> = new Map();
const NO_WORKTREES: ReadonlyMap<string, WorktreeInfo[]> = new Map();

/** A file name's colour by the turn's change: new green, edited yellow, deleted red. */
const CHANGE_COLOR: Record<FileDiff["change"], string> = {
  added: "text-ok",
  modified: "text-warn",
  renamed: "text-warn",
  deleted: "text-destructive",
};

function FileRow({ entry, sessionId, scope, git }: { entry: ScopedFile; sessionId: string; scope: { kind: "turn"; key: string }; git: boolean }) {
  const t = useT();
  const { file } = entry;
  const { dir, name } = splitDisplayPath(entry.display);
  const hasPreview = !file.binary && file.edits.some((edit) => edit.hunks.some((hunk) => hunk.lines.length > 0));
  return (
    <li>
      <Tooltip label={file.path} anchorClassName="flex min-w-0 w-full" dismissOnPointerLeave
        interactive={hasPreview} matchAnchorWidth={hasPreview} className="[overflow-wrap:anywhere]"
        render={hasPreview ? () => <>
          {entry.checkout?.git && git && <div className="group/checkout-title border-b border-divider px-2 py-1" data-checkout-preview=""><CheckoutBadge checkout={entry.checkout} git /></div>}
          <DiffBlock path={file.path} edits={file.edits} maxRows={12} context={2} preview />
        </> : undefined}>
        <button
          type="button"
          aria-label={file.path}
          onClick={() => void openReview(sessionId, scope, file.path)}
          data-turn-edits-file={file.path}
          className={cn("flex w-full items-center gap-2 px-3 py-1 text-left text-xs hover:bg-accent", FOCUS_RING_INSET)}
        >
          <span className="min-w-0 flex-1 truncate font-mono">
            <span className="text-muted-foreground">{dir}</span>
            {/* Coloured by what **this turn** did to the file (owner, 2026-10-21), not by its VCS
                state now: the card is a record of the turn, and a file committed since would read as
                untouched. The words beside it still say added/deleted, so colour is never the only cue. */}
            <span className={CHANGE_COLOR[file.change]} data-turn-edits-change={file.change}>{name}</span>
          </span>
          {entry.temp && <span className="shrink-0 text-muted-foreground" data-turn-edits-temp="">{t("session.review.card.temp")}</span>}
          {entry.ignored && <span className="shrink-0 text-muted-foreground" data-turn-edits-ignored="">{t("session.review.card.ignored")}</span>}
          {file.change === "added" && <span className="shrink-0 text-ok">{t("session.review.added")}</span>}
          {file.change === "deleted" && <span className="shrink-0 text-destructive">{t("session.review.deleted")}</span>}
          {file.binary ? (
            <span className="shrink-0 text-muted-foreground">{t("session.review.card.binary")}</span>
          ) : (
            <DiffCounts added={file.added} removed={file.removed} className="shrink-0" />
          )}
        </button>
      </Tooltip>
    </li>
  );
}
