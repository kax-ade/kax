/**
 * The session Summary card (#1031): the plan, the subagents, what the chat produced and the MCP
 * servers it has, in one quiet card at the top right of the chat panel — Codex desktop's summary.
 *
 * # Two shells, one body
 *
 * - **Wide** (a panel of its own, at or above `SUMMARY_CARD_BREAKPOINT_PX`): pinned in the panel's
 *   top-right corner below the header, beside the text column rather than over it — the transcript's
 *   scroll box gives up `SUMMARY_CARD_RESERVE_REM` on the right while it is open (see
 *   {@link summaryReserveStyle}). Open by default, closable from its own ✕ or the header toggle.
 * - **Narrow** (a smaller panel, or one of several): a popover from the header's toggle, laid over
 *   the transcript. Closed by default; Esc, the toggle or a click outside closes it. The popover
 *   primitive owns dismissal and focus: focus moves into the card when the toggle opened it, and
 *   back to the toggle when it closes.
 *
 * Both shells draw {@link SummaryBody}, so the two modes cannot come to list different things.
 *
 * # What replaced what
 *
 * This card is where the plan and the agents live now. The collapsible agent board and the
 * "N subagents running" strip that sat above the composer are gone — the card lists everything they
 * did, running and finished, with each row still opening the child or the command beside the chat.
 */

import { forwardRef, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Circle,
  CircleCheck,
  CircleDot,
  CircleX,
  FileText,
  ImageIcon,
  ListTodo,
  Plug,
  Terminal,
  X,
} from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { useSessionState } from "../../react/context.js";
import { subagentsOf } from "../../store/subagents.js";
import { openShell } from "../openSubagent.js";
import { useOpenSubagentInPanel, useSessionSubagents } from "../../hooks/useSessionSubagents.js";
import { openReview } from "../openReview.js";
import { DiffCounts } from "../diff/DiffCounts.js";
import { openImageInPanel } from "../chatImages/openImageInPanel.js";
import type { GalleryImage } from "../chatImages/source.js";
import { imageMimeType } from "../markdown/images.js";
import { sessionTitle } from "../session-list.js";
import { buttonVariants } from "../ui/button.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "../ui/focus.js";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover.js";
import { planProgress, type AgentBoard as AgentBoardData, type BoardPlanEntry, type ShellRow } from "../transcript/board.js";
import { describeActivity } from "../transcript/ActivityLine.js";
import { sessionActivity } from "../transcript/activity.js";
import { elapsedMs, formatElapsed } from "../transcript/elapsed.js";
import { useFileLinkHost } from "../transcript/fileLinks.js";
import { mcpStatusOf, sortForDisplay, type McpServerRow } from "../transcript/mcp.js";
import { resolveFilePath } from "../transcript/pathScope.js";
import { shellStatusLabel } from "../transcript/shellStatus.js";
import {
  SUMMARY_CARD_RESERVE_REM,
  sessionBoard,
  sessionOutputs,
  summarySubagents,
  type SummaryOutput,
  type SummarySubagent,
} from "./summaryModel.js";
import type { SummaryCardState } from "./useSummaryCard.js";

/** Rows a list shows before the Claude CLI's `↓ N more`. */
const LIST_LIMIT = 5;

/** The testid every shell of the card carries, for the e2e specs and the scenarios. */
export const SUMMARY_CARD_TESTID = "summary-card";

/**
 * The style the transcript area takes while the card is pinned beside it: a custom property the
 * scroll box's right padding reads (`Transcript.tsx`). `undefined` when nothing is pinned, so the
 * text column is exactly as wide as it was before the card existed.
 */
export function summaryReserveStyle(state: SummaryCardState): CSSProperties | undefined {
  if (state.mode !== "wide" || !state.open) return undefined;
  return { ["--summary-card-reserve" as string]: `${SUMMARY_CARD_RESERVE_REM}rem` };
}

// ---------------------------------------------------------------------------------------------
// The popover's root and the header toggle
// ---------------------------------------------------------------------------------------------

/**
 * The popover's root, around the whole panel: the toggle lives in the header — which buddy mode
 * portals into the title bar — and the card inside the transcript, and one root is what ties the
 * anchor to the content across that portal. Renders no DOM.
 */
export function SummaryPopoverRoot({ state, children }: { state: SummaryCardState; children: ReactNode }) {
  return (
    <Popover open={state.mode === "narrow" && state.open} onOpenChange={(open) => state.setOpen(open)}>
      {children}
    </Popover>
  );
}

/** The header's list-icon button. `aria-expanded` says whether the card is on screen, either mode. */
export const SummaryToggle = forwardRef<HTMLButtonElement, { state: SummaryCardState; controls: string }>(
  function SummaryToggle({ state, controls }, ref) {
    const t = useT();
    const label = state.open ? t("summary.card.hide") : t("summary.card.show");
    return (
      <PopoverAnchor asChild>
        <button
          ref={ref}
          type="button"
          data-testid="summary-toggle"
          data-mode={state.mode}
          aria-expanded={state.open}
          // Only while the card exists to point at: an `aria-controls` naming a missing id is an error.
          aria-controls={state.open ? controls : undefined}
          aria-label={label}
          title={label}
          onClick={() => state.setOpen(!state.open)}
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon" }),
            "h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
            state.open && "bg-accent text-foreground",
            FOCUS_RING,
          )}
        >
          <ListTodo aria-hidden />
        </button>
      </PopoverAnchor>
    );
  },
);

// ---------------------------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------------------------

export interface SummaryCardProps {
  readonly id: string;
  readonly sessionId: string;
  /** From {@link useSummaryContent}. */
  readonly content: SummaryContent;
  readonly state: SummaryCardState;
  /** Where focus goes back to when the card closes. */
  readonly toggle: React.RefObject<HTMLButtonElement | null>;
  readonly onOpenMcp: () => void;
  readonly onOpenSubagent?: (sessionId: string) => void | Promise<void>;
  readonly onOpenShell?: (sessionId: string, taskId: string) => void | Promise<void>;
  /** Open one file's diff in the session's Review tab (#1041). */
  readonly onOpenDiff?: (sessionId: string, path: string) => void | Promise<void>;
  /** Open an image in a right-panel tab (#1045). */
  readonly onOpenImage?: (image: GalleryImage) => void | Promise<void>;
}

/** The whole session's edits, scrolled to the file: the card lists files across every turn. */
function openFileDiff(sessionId: string, path: string): Promise<void> {
  return openReview(sessionId, { kind: "session" }, path);
}

/**
 * The card in whichever shell the mode calls for. Must be rendered inside the popover root
 * ({@link SummaryPopoverRoot}) and — for Outputs to open anything — inside the transcript's
 * `FileLinkProvider`, which resolves the session's machine and working directory.
 */
export function SummaryCard(props: SummaryCardProps) {
  const t = useT();
  const { state, toggle, id } = props;
  const dismissedOutside = useRef(false);

  if (state.mode === "wide") {
    if (!state.open) return null;
    return (
      <aside
        id={id}
        data-testid={SUMMARY_CARD_TESTID}
        data-mode="wide"
        aria-label={t("summary.card.aria")}
        className={cn(
          CARD_SURFACE,
          "absolute right-3 top-3 z-20 max-h-[calc(100%-1.5rem)] w-72",
        )}
      >
        <SummaryBody
          {...props}
          onClose={() => {
            state.setOpen(false);
            toggle.current?.focus();
          }}
        />
      </aside>
    );
  }

  return (
    <PopoverContent
      id={id}
      data-testid={SUMMARY_CARD_TESTID}
      data-mode="narrow"
      aria-label={t("summary.card.aria")}
      side="bottom"
      align="end"
      sideOffset={6}
      collisionPadding={8}
      onOpenAutoFocus={(event) => {
        /*
          A popover the reader just opened takes focus, as a menu does; one that is open because they
          left it open last time must not pull focus out of the composer on every chat they open.
        */
        event.preventDefault();
        // The card itself rather than its first control, so the ✕ does not light up on every open.
        if (state.takeFocusRequest()) (event.currentTarget as HTMLElement | null)?.focus();
      }}
      onCloseAutoFocus={(event) => {
        /*
          The anchor is not a Radix trigger, so the primitive has nowhere to return focus: say where.
          Back to the toggle after Esc, the ✕ or the toggle itself - but not after a press or a Tab
          outside, which already put focus where the reader was going (the composer, most often).
        */
        event.preventDefault();
        if (dismissedOutside.current) dismissedOutside.current = false;
        else toggle.current?.focus();
      }}
      onInteractOutside={(event) => {
        // A press on the toggle is the toggle's to handle; dismissing here first would reopen it.
        if (toggle.current?.contains(event.target as Node)) event.preventDefault();
        else dismissedOutside.current = true;
      }}
      tabIndex={-1}
      className={cn(CARD_SURFACE, "w-72 p-0 max-h-[min(var(--radix-popover-content-available-height),40rem)]")}
    >
      <SummaryBody {...props} onClose={() => state.setOpen(false)} />
    </PopoverContent>
  );
}

/**
 * A raised surface, borderless, in the popover's colour: the quiet language the transcript's rows
 * speak (no heavy frame), lifted just enough to read as floating over the conversation. `surface-pop`
 * lets the Zero theme draw its own edge and shadow.
 */
const CARD_SURFACE =
  "surface-pop overflow-y-auto overscroll-contain rounded-md bg-popover text-popover-foreground shadow-md scrollbar-monaco";

function hasPlan(board: AgentBoardData): boolean {
  return board.plan !== undefined && board.plan.length > 0;
}

/** Everything the card lists, derived once per panel and shared by the mode rule and the card. */
export interface SummaryContent {
  readonly board: AgentBoardData;
  readonly subagents: readonly SummarySubagent[];
  readonly outputs: readonly SummaryOutput[];
  readonly servers: readonly McpServerRow[];
  /** No section has anything in it. */
  readonly empty: boolean;
}

/**
 * The card's contents for one session. Called by `SessionPanel` rather than inside the card, because
 * whether there is anything to show is also an input to the card's *mode*: an empty summary is never
 * pinned (see `summaryCardMode`), so a new chat keeps its whole column until the agent starts work.
 */
export function useSummaryContent(sessionId: string, events: readonly SessionEventMsg[]): SummaryContent {
  // Same memo bargain as the board had: `insertBySeq` returns the same array when nothing changed.
  const board = useMemo(() => sessionBoard(events), [events]);
  const outputs = useMemo(() => sessionOutputs(events), [events]);
  const mcp = useMemo(() => mcpStatusOf(events), [events]);
  const roster = useSessionState(useShallow((s) => subagentsOf(s.sessions.values(), sessionId)));
  const transcripts = useSessionState((s) => s.transcripts);
  // One source of truth for subagents: the same list the per-turn card and a subagent tab read.
  const runs = useSessionSubagents(sessionId, events);
  const subagents = useMemo(
    () =>
      summarySubagents(
        runs,
        roster.map((session) => ({ session, title: sessionTitle(session, transcripts) })),
      ),
    [runs, roster, transcripts],
  );
  return useMemo(() => {
    const servers = mcp === undefined ? [] : sortForDisplay(mcp.servers);
    // A cleared plan (`entries: []`) is not something to show: the scrollback already says so.
    const empty =
      !hasPlan(board) && subagents.length === 0 && board.shells.length === 0 && outputs.length === 0 && servers.length === 0;
    return { board, subagents, outputs, servers, empty };
  }, [board, subagents, outputs, mcp]);
}

function SummaryBody({
  sessionId,
  content,
  onOpenMcp,
  onOpenSubagent,
  onOpenShell = openShell,
  onOpenDiff = openFileDiff,
  onOpenImage = openImageInPanel,
  onClose,
}: SummaryCardProps & { onClose: () => void }) {
  const t = useT();
  const { board, subagents, outputs, servers } = content;
  // Opens only a child of this session (`useOpenSubagentInPanel`); a test may inject its own.
  const openChild = useOpenSubagentInPanel(sessionId);
  const openSubagentRow = onOpenSubagent ?? ((childId: string) => void openChild(childId));

  const sections: ReactNode[] = [];
  if (hasPlan(board)) sections.push(<PlanSection key="plan" plan={board.plan!} />);
  if (subagents.length > 0) {
    sections.push(<SubagentsSection key="subagents" rows={subagents} onOpen={openSubagentRow} />);
  }
  if (board.shells.length > 0) {
    sections.push(<ShellsSection key="shells" sessionId={sessionId} rows={board.shells} onOpen={onOpenShell} />);
  }
  if (outputs.length > 0) {
    sections.push(<OutputsSection key="outputs" sessionId={sessionId} outputs={outputs} onOpenDiff={onOpenDiff} onOpenImage={onOpenImage} />);
  }
  if (servers.length > 0) sections.push(<SourcesSection key="sources" servers={servers} onOpen={onOpenMcp} />);

  return (
    <div className="relative py-1.5 text-sm">
      <button
        type="button"
        data-testid="summary-close"
        aria-label={t("summary.card.close")}
        title={t("summary.card.close")}
        onClick={onClose}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon" }),
          "absolute right-1.5 top-1.5 z-10 h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
          FOCUS_RING,
        )}
      >
        <X aria-hidden />
      </button>
      {sections.length === 0 ? (
        <p data-testid="summary-empty" className="px-3 py-2 pr-9 text-xs text-muted-foreground">
          {t("summary.card.empty")}
        </p>
      ) : (
        sections
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------

function Section({
  id,
  title,
  aside,
  children,
}: {
  id: string;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    // Hairline seams between sections, inset like Codex's; none above the first.
    <section
      data-summary-section={id}
      aria-label={title}
      className="mx-3 border-border/60 py-1.5 [&:not(:first-of-type)]:border-t"
    >
      {/* `pr-7` keeps the first section's title clear of the close button in the corner. */}
      <h3 className="flex items-baseline gap-2 py-1 pr-7 text-xs font-medium text-muted-foreground">
        <span>{title}</span>
        {aside}
      </h3>
      {children}
    </section>
  );
}

/** A row that is a button when it opens something and a plain line when it does not. */
function Row({
  testId,
  data,
  title,
  onOpen,
  children,
}: {
  testId: string;
  data?: Record<string, string>;
  title?: string;
  onOpen?: (() => void) | undefined;
  children: ReactNode;
}) {
  const body = "flex w-full min-w-0 items-center gap-2 rounded-sm px-1 py-1 text-left";
  const attrs = Object.fromEntries(Object.entries(data ?? {}).map(([key, value]) => [`data-${key}`, value]));
  if (onOpen === undefined) {
    return (
      <li data-testid={testId} {...attrs} className={body}>
        {children}
      </li>
    );
  }
  return (
    <li>
      <button
        type="button"
        data-testid={testId}
        {...attrs}
        title={title === undefined ? undefined : truncateForTooltip(title)}
        onClick={onOpen}
        className={cn(body, "hover:bg-accent", FOCUS_RING_ROW)}
      >
        {children}
      </button>
    </li>
  );
}

/** The first {@link LIST_LIMIT} rows, then `↓ N more` — the Claude CLI's overflow. */
function Overflow<T>({ items, render }: { items: readonly T[]; render: (item: T) => ReactNode }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, LIST_LIMIT);
  const hidden = items.length - shown.length;
  return (
    <>
      <ul role="list">{shown.map(render)}</ul>
      {items.length > LIST_LIMIT ? (
        <button
          type="button"
          data-testid="summary-more"
          aria-expanded={all}
          onClick={() => setAll((was) => !was)}
          className={cn("mt-0.5 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground", FOCUS_RING)}
        >
          {all ? t("summary.card.less") : `↓ ${t("summary.card.more", { count: hidden })}`}
        </button>
      ) : null}
    </>
  );
}

function PlanSection({ plan }: { plan: readonly BoardPlanEntry[] }) {
  const t = useT();
  const { done, total } = planProgress(plan);
  // The task the agent is on: the first in progress. Only one is highlighted, even if the agent
  // marked several, so the eye has one place to land.
  const current = plan.findIndex((entry) => entry.status === "in_progress");
  return (
    <Section
      id="plan"
      title={t("summary.plan.title")}
      aside={<span className="tabular-nums text-2xs">{t("summary.plan.progress", { done, total })}</span>}
    >
      <ol role="list" data-testid="summary-plan">
        {plan.map((entry, index) => {
          const isCurrent = index === current;
          const Mark = entry.status === "completed" ? CircleCheck : isCurrent || entry.status === "in_progress" ? CircleDot : Circle;
          return (
            // Index-keyed: a plan is a replacement with no entry identity (protocol `PlanData`).
            <li
              key={index}
              data-testid="summary-plan-item"
              data-status={entry.status}
              {...(isCurrent ? { "aria-current": "step" as const } : {})}
              className={cn(
                "flex items-start gap-2 rounded-sm px-1 py-0.5",
                isCurrent && "bg-accent font-medium text-foreground",
                entry.status === "completed" && "text-muted-foreground line-through",
              )}
            >
              <Mark
                aria-hidden
                className={cn(
                  "mt-0.5 size-3.5 shrink-0",
                  isCurrent ? "text-primary" : "text-muted-foreground",
                )}
              />
              <span className="sr-only">{planStatusWord(entry.status, t)}</span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{entry.content}</span>
              {isCurrent ? <span className="sr-only">{t("summary.plan.current")}</span> : null}
            </li>
          );
        })}
      </ol>
    </Section>
  );
}

/** A plan task's state in words, for the reader who gets neither the mark nor the strike-through. */
function planStatusWord(status: string, t: ReturnType<typeof useT>): string {
  if (status === "completed") return t("session.agent.planTaskDone");
  if (status === "in_progress") return t("session.agent.planTaskRunning");
  if (status === "pending") return t("session.agent.planTaskPending");
  return t("session.agent.planTaskUnknown");
}

/** `Date.now()`, re-read every second while `active` — the running rows' elapsed readout. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function SubagentsSection({
  rows,
  onOpen,
}: {
  rows: readonly SummarySubagent[];
  onOpen: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  const running = rows.some((row) => row.status === "running");
  const now = useNow(running);
  const transcripts = useSessionState((s) => s.transcripts);
  return (
    <Section id="subagents" title={t("summary.subagents.title")}>
      <Overflow
        items={rows}
        render={(row) => {
          // The child's own activity when its transcript is here and nothing better was reported.
          const childEvents = row.sessionId === undefined ? undefined : transcripts.get(row.sessionId);
          const live = row.status === "running" && childEvents !== undefined ? sessionActivity(childEvents) : undefined;
          const activity = row.activity ?? (live?.kind === "running" ? describeActivity(t, live) : undefined);
          const end = row.endedAt ?? (row.status === "running" ? new Date(now).toISOString() : undefined);
          const ms = elapsedMs(row.startedAt, end);
          const status =
            row.status === "running"
              ? t("session.agent.agentRunning")
              : row.status === "failed"
                ? t("session.agent.agentFailed")
                : row.status === "cancelled"
                  ? t("session.subagents.statusCancelled")
                  : t("summary.subagents.statusDone");
          const meta = [
            ms === undefined || ms < 0 ? undefined : formatElapsed(ms, t),
            row.tokens === undefined ? undefined : t("summary.subagents.tokens", { count: row.tokens }),
          ].filter((part): part is string => part !== undefined);
          const sessionId = row.sessionId;
          return (
            <Row
              key={row.key}
              testId="summary-subagent"
              data={{ status: row.status, ...(sessionId === undefined ? {} : { "session-id": sessionId }) }}
              title={t("summary.subagents.open", { name: row.name })}
              onOpen={sessionId === undefined ? undefined : () => void onOpen(sessionId)}
            >
              <StatusDot status={row.status} label={status} />
              <span className="flex min-w-0 flex-1 flex-col">
                {/* The delegation's description or the child's title — model output, text only. */}
                <span className={cn("truncate", row.status !== "running" && "text-muted-foreground")}>{row.name}</span>
                {activity === undefined ? null : (
                  <span data-testid="summary-subagent-activity" className="truncate text-2xs text-muted-foreground">
                    {activity}
                  </span>
                )}
              </span>
              {meta.length === 0 ? null : (
                <span className="shrink-0 self-start pt-0.5 tabular-nums text-2xs text-muted-foreground">
                  {meta.join(" · ")}
                </span>
              )}
            </Row>
          );
        }}
      />
    </Section>
  );
}

/** ● running, ○ done (amber when cancelled), ✕ failed — the Claude CLI's dots, with the word for a screen reader. */
function StatusDot({ status, label }: { status: SummarySubagent["status"]; label: string }) {
  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center self-start pt-1">
      {status === "failed" ? (
        <CircleX aria-hidden className="size-3 text-destructive" />
      ) : (
        <span
          aria-hidden
          className={cn(
            "inline-block size-2 rounded-full",
            status === "running"
              ? "bg-ok motion-safe:animate-pulse"
              : status === "cancelled"
                ? "border border-warn"
                : "border border-muted-foreground",
          )}
        />
      )}
      <span className="sr-only">{label}</span>
    </span>
  );
}

function ShellsSection({
  sessionId,
  rows,
  onOpen,
}: {
  sessionId: string;
  rows: readonly ShellRow[];
  onOpen: (sessionId: string, taskId: string) => void | Promise<void>;
}) {
  const t = useT();
  return (
    <Section id="shells" title={t("summary.shells.title")}>
      <Overflow
        items={rows}
        render={(row) => (
          <Row
            key={row.toolCallId}
            testId="summary-shell"
            data={{ "task-id": row.taskId, status: row.status }}
            title={t("session.shells.open", { title: row.label })}
            onOpen={() => void onOpen(sessionId, row.taskId)}
          >
            <Terminal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            {/* `input.description`, else the command's first line — model output, text only. */}
            <span className="min-w-0 flex-1 truncate">{row.label}</span>
            <span
              className={cn(
                "shrink-0 text-2xs",
                row.status === "failed" ? "text-destructive" : "text-muted-foreground",
              )}
            >
              {shellStatusLabel(t, row)}
            </span>
          </Row>
        )}
      />
    </Section>
  );
}

function OutputsSection({
  sessionId,
  outputs,
  onOpenDiff,
  onOpenImage,
}: {
  sessionId: string;
  outputs: readonly SummaryOutput[];
  onOpenDiff: (sessionId: string, path: string) => void | Promise<void>;
  onOpenImage: (image: GalleryImage) => void | Promise<void>;
}) {
  const t = useT();
  const host = useFileLinkHost();
  return (
    <Section id="outputs" title={t("summary.outputs.title")}>
      <Overflow
        items={outputs}
        render={(output) => {
          // An image opens as itself; anything else opens at its diff in the session's Review tab,
          // which reads the same edit model this list came from. No host is an archive read in the
          // page, where there is no machine to open a file on — but its diff is still in the events.
          const absolute = host === undefined ? undefined : resolveFilePath({ path: output.path }, host.scope);
          const mime = absolute === undefined ? undefined : imageMimeType(absolute);
          const open = output.image
            ? host === undefined || absolute === undefined || mime === undefined
              ? undefined
              : () =>
                  void onOpenImage({
                    key: absolute,
                    name: output.name,
                    machineName: host.machineName,
                    source: { kind: "file", machineId: host.machineId, path: absolute, mime },
                  })
            : () => void onOpenDiff(sessionId, output.path);
          const Icon = output.image ? ImageIcon : FileText;
          return (
            <Row
              key={output.path}
              testId="summary-output"
              data={{ path: output.path, kind: output.image ? "image" : "file", change: output.change }}
              title={`${t(output.image ? "summary.outputs.open" : "summary.outputs.openDiff", { name: output.name })}\n${absolute ?? output.path}`}
              onOpen={open}
            >
              <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{output.name}</span>
              {output.image ? <span className="sr-only">{t("summary.outputs.image")}</span> : null}
              {output.image || output.rewritten ? null : (
                <DiffCounts added={output.added} removed={output.removed} className="shrink-0 text-2xs" />
              )}
            </Row>
          );
        }}
      />
    </Section>
  );
}

function SourcesSection({ servers, onOpen }: { servers: readonly McpServerRow[]; onOpen: () => void }) {
  const t = useT();
  return (
    <Section id="sources" title={t("summary.sources.title")}>
      <Overflow
        items={servers}
        render={(server) => {
          const broken = server.status === "failed" || server.status === "needs-auth";
          return (
            <Row
              key={server.name}
              testId="summary-source"
              data={{ name: server.name, status: server.status }}
              title={t("summary.sources.open", { name: server.name })}
              onOpen={onOpen}
            >
              <Plug aria-hidden className={cn("size-3.5 shrink-0", broken ? "text-destructive" : "text-muted-foreground")} />
              {/* The vendor's name for the server — config data, text only. */}
              <span className="min-w-0 flex-1 truncate">{server.name}</span>
              <span className={cn("shrink-0 text-2xs", broken ? "text-destructive" : "text-muted-foreground")}>
                {mcpStatusWord(server.status, t)}
              </span>
            </Row>
          );
        }}
      />
    </Section>
  );
}

function mcpStatusWord(status: string, t: ReturnType<typeof useT>): string {
  switch (status) {
    case "connected":
      return t("session.mcp.statusConnected");
    case "pending":
      return t("session.mcp.statusPending");
    case "failed":
      return t("session.mcp.statusFailed");
    case "needs-auth":
      return t("session.mcp.statusNeedsAuth");
    case "disabled":
      return t("session.mcp.statusDisabled");
    default:
      // An open enum on the wire: a newer daemon's word, drawn verbatim rather than guessed at.
      return status;
  }
}
