/**
 * The session Summary card (#1031): the plan, the subagents, what the chat produced and the MCP
 * servers it has, in one quiet card at the top right of the chat panel — Codex desktop's summary.
 *
 * # Two shells, one body
 *
 * - **Wide** (a panel of its own, at or above `SUMMARY_CARD_BREAKPOINT_PX`): pinned in the panel's
 *   top-right corner below the header, **floating over the margin beside the text column**. The
 *   column is centred on the pane and knows nothing about the card — it neither narrows nor shifts
 *   to make room, which is the owner's correction of 2026-10-01: "the chat should be in the middle
 *   and do not consider the width of the panel. the panel should be like a floating panel". The
 *   breakpoint is derived from that margin, so where the card pins it has 300px of empty space to
 *   sit in. Open by default, closable from its own ✕ or the header toggle.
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

import { Fragment, forwardRef, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { useSessionState } from "../../react/context.js";
import { subagentsOf } from "../../store/subagents.js";
import { selectEnabledAppPlugins } from "../../store/enabledAppPlugins.js";
import { openShell } from "../openSubagent.js";
import { useOpenSubagentInPanel, useSessionSubagents } from "../../hooks/useSessionSubagents.js";
import { openReview } from "../openReview.js";
import { DiffCounts } from "../diff/DiffCounts.js";
import { openImageInPanel } from "../chatImages/openImageInPanel.js";
import type { GalleryImage } from "../chatImages/source.js";
import { imageMimeType } from "../markdown/images.js";
import { sessionTitle } from "../session-list.js";
import { buttonVariants } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Popover, PopoverAnchor, PopoverContent } from "../ui/popover.js";
import { MoreAgents, Overflow, Row, Section } from "./SectionKit.js";
import { planProgress, type AgentBoard as AgentBoardData, type BoardPlanEntry, type ShellRow } from "../transcript/board.js";
import { LoopControls, LoopFacts, type LoopHandlers } from "../transcript/AutomationSection.js";
import { automationOf, type LoopRow } from "../transcript/automation.js";
import { describeActivity } from "../transcript/ActivityLine.js";
import { sessionActivity } from "../transcript/activity.js";
import { elapsedMs, formatElapsed } from "../transcript/elapsed.js";
import { useFileLinkHost } from "../transcript/fileLinks.js";
import { mcpStatusOf, sortForDisplay, type McpServerRow } from "../transcript/mcp.js";
import { resolveFilePath } from "../transcript/pathScope.js";
import { shellStatusLabel } from "../transcript/shellStatus.js";
import {
  sessionBoard,
  sessionOutputs,
  subagentGroups,
  summarySubagents,
  type SummaryOutput,
  type SummarySectionId,
  type SummarySubagent,
} from "./summaryModel.js";
import { pluginSummarySections, SUMMARY_PANEL_ID, SUMMARY_SECTION_ORDER, withPluginSections, type SummarySection } from "./summarySections.js";
import { PluginSectionFrame } from "./PluginSectionFrame.js";
import { useSectionFolds, useSubagentsView } from "./useSummaryPrefs.js";
import type { SummaryCardState } from "./useSummaryCard.js";
import { Tooltip } from "../ui/tooltip.js";

/** The testid every shell of the card carries, for the e2e specs and the scenarios. */
export const SUMMARY_CARD_TESTID = "summary-card";

/*
  **There is no `summaryReserveStyle` any more, and its absence is the design** (owner, 2026-10-01:
  "the chat should be in the middle and do not consider the width of the panel. the panel should be
  like a floating panel"). It published `--summary-card-reserve` so the transcript's scroll box could
  hold a gutter open for the card, which is what made the text sit off-centre.

  The card floats over the margin beside a column centred on the pane, so **nothing in the column's
  geometry mentions the card** - not its width, not whether it is open, not the panel's mode. Closing
  the card cannot move a line of text, by construction rather than by a rule that has to keep being
  right, which is why there is no function left to keep honest. A future change that wants the column
  to make room for the card has to reintroduce this deliberately, and `e2e/transcript-rounds.spec.ts`
  asserts the two margins are equal precisely so that it does not happen by accident.
*/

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

/**
 * The header's list-icon button. `aria-expanded` says whether the card is on screen, either mode.
 *
 * `reading` puts a small pulsing mark on it while the background reader is still paging this
 * chat's history in (`SessionState.historyReading`): the card's plan is drawn from what is held, so
 * until the reading finishes an older plan may still turn up. Said in the tooltip and the accessible
 * name too, since a dot alone is not a sentence.
 */
export const SummaryToggle = forwardRef<HTMLButtonElement, { state: SummaryCardState; controls: string; reading?: boolean }>(
  function SummaryToggle({ state, controls, reading = false }, ref) {
    const t = useT();
    const base = state.open ? t("summary.card.hide") : t("summary.card.show");
    const label = reading ? `${base} (${t("summary.card.readingHistory")})` : base;
    return (
      <Tooltip label={label}><PopoverAnchor asChild>
        <button
          ref={ref}
          type="button"
          data-testid="summary-toggle"
          data-mode={state.mode}
          aria-expanded={state.open}
          // Only while the card exists to point at: an `aria-controls` naming a missing id is an error.
          aria-controls={state.open ? controls : undefined}
          aria-label={label}
          onClick={() => state.setOpen(!state.open)}
          data-reading={reading ? "" : undefined}
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon" }),
            "relative h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
            state.open && "bg-accent text-foreground",
            FOCUS_RING,
          )}
        >
          <ListTodo aria-hidden />
          {reading ? (
            <span
              aria-hidden
              data-testid="summary-toggle-reading"
              className="pointer-events-none absolute right-0.5 top-0.5 size-1.5 animate-pulse rounded-full bg-primary"
            />
          ) : null}
        </button>
      </PopoverAnchor></Tooltip>
    );
  },
);

// ---------------------------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------------------------

export interface SummaryCardProps {
  readonly readOnly?: boolean;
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
  /**
   * Change the session's loop status (#1063): the `Loop` section's pause, resume and stop.
   *
   * Injected rather than read from the store here, which is how every other control in this card
   * reaches the daemon: the card is a pure view of `content`, and a section that called the
   * controller itself would be a second path from a card to a command. `SessionPanel` passes
   * `controller.setLoopStatus` bound to this session, the same three calls the strip above the
   * composer used to make for itself.
   */
  readonly onLoopStatus?: (status: "paused" | "active" | "cleared") => void;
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
  const buddy = useSessionState((s) => s.layoutMode === "buddy");
  /*
    **In buddy mode the popover ends at the app's right edge**, not at the toggle (owner, 2026-10-23).
    The toggle sits at the right of the *chat's* group, and on a narrow window that group is a thin
    column with the reference group beside it: right-aligned to the toggle, the card hung off to the
    left, over the sidebar. A virtual anchor at the toggle's height and the editor area's right edge
    puts it where the reader looks for a side panel. A workbench split keeps the toggle, so a card
    never opens over the other chat.
  */
  const edgeAnchor = useMemo(() => (buddy ? {
    getBoundingClientRect() {
      const at = toggle.current?.getBoundingClientRect();
      const area = document.querySelector(".part.editor")?.getBoundingClientRect();
      const right = (area?.right ?? document.documentElement.clientWidth) - EDGE_INSET_PX;
      const width = at?.width ?? 0;
      return new DOMRect(right - width, at?.y ?? 0, width, at?.height ?? 0);
    },
  } : undefined), [buddy, toggle]);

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
      {...(edgeAnchor === undefined ? {} : { anchor: edgeAnchor })}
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
      className={cn(CARD_SURFACE, "w-72 p-0 max-h-[min(var(--available-height),40rem)]")}
    >
      <SummaryBody {...props} onClose={() => state.setOpen(false)} />
    </PopoverContent>
  );
}

/** The narrow card's gap from the editor area's right edge in buddy mode. */
const EDGE_INSET_PX = 8;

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

/** Everything the card lists, derived once per panel. */
export interface SummaryContent {
  readonly board: AgentBoardData;
  readonly subagents: readonly SummarySubagent[];
  readonly outputs: readonly SummaryOutput[];
  readonly servers: readonly McpServerRow[];
  /**
   * The session's standing automation (#1063), or `undefined` for a session that has none.
   *
   * Here rather than derived in the section because the *card* has to know whether there is a loop
   * before it can choose between the section's body and its empty state, and deriving it twice would
   * be two answers to the same question.
   */
  readonly loop: LoopRow | undefined;
}

/**
 * The card's contents for one session.
 *
 * Derived once per panel rather than inside the card, so the sections the card draws and anything
 * else that needs the same lists agree by construction. It is no longer an input to the card's
 * *mode*: #1063 removed that, and the card now pins whether or not it has anything to show.
 */
export function useSummaryContent(sessionId: string, events: readonly SessionEventMsg[]): SummaryContent {
  // Same memo bargain as the board had: `insertBySeq` returns the same array when nothing changed.
  const board = useMemo(() => sessionBoard(events), [events]);
  const outputs = useMemo(() => sessionOutputs(events), [events]);
  // The loop, from the same derivation the composer's strip reads (#1063).
  const loop = useMemo(() => automationOf(events).loop, [events]);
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
  return useMemo(
    () => ({ board, subagents, loop, outputs, servers: mcp === undefined ? [] : sortForDisplay(mcp.servers) }),
    [board, subagents, loop, outputs, mcp],
  );
}

function SummaryBody({
  sessionId,
  content,
  onOpenMcp,
  onOpenSubagent,
  onOpenShell = openShell,
  onOpenDiff = openFileDiff,
  onOpenImage = openImageInPanel,
  onLoopStatus = () => {},
  readOnly = false,
  onClose,
}: SummaryCardProps & { onClose: () => void }) {
  const t = useT();
  const { board, subagents, outputs, servers } = content;
  // Opens only a child of this session (`useOpenSubagentInPanel`); a test may inject its own.
  const openChild = useOpenSubagentInPanel(sessionId);
  const openSubagentRow = onOpenSubagent ?? ((childId: string) => void openChild(childId));
  // The plugin sections this panel offers, from the roster of the machine that holds this session.
  // The card is a session-scoped surface, so it stands at `session` -- the same level the session
  // header offers editors at, with the same rule for what may be offered.
  const roster = useSessionState((s) => {
    const machineId = s.sessions.get(sessionId)?.machineId;
    return machineId === undefined ? undefined : s.machines.get(machineId)?.plugins;
  });
  // The app-wide installed set, minus the locally disabled subset -- the same selector the widget
  // layer reads, so the two agree on what "installed" means.
  const installed = useSessionState(selectEnabledAppPlugins);
  const pluginSections = useMemo(
    () => pluginSummarySections(roster, SUMMARY_PANEL_ID, "session", installed),
    [roster, installed],
  );
  /*
    **Collapse is the store's state now, for built-in and plugin sections alike (#1077).**

    It used to be a `useState<ReadonlySet<string>>` here, for the reason the plugin frame records:
    a section that remounted would spring back open, and the frame host tears its frame down on
    collapse, so the state had to outlive the frame. Component state outlives a *frame* but not the
    card, and the owner asked for the fold to survive the panel closing and reopening - and a
    restart. `useSectionFolds` reads and writes `SessionState.summaryCardSections`, which is the
    one mechanism both kinds of section now use, so a plugin's section and the plan cannot come to
    disagree about what "folded" means.
  */
  const { folded: collapsedSections, toggle: toggleSection } = useSectionFolds();

  /*
  /*
    Always present (#1063): Goals, Subagents and Outputs, each with a quiet line saying what it is
    waiting for - the owner asked for the card to show even in a chat where nothing has happened yet,
    and an honest "No plan yet" is what that card says. Background commands and Sources have no
    useful empty state (most chats never start either) and keep appearing only when they have rows.
    Git is not a built-in: it is the `cadre.git-panel` plugin's section, which joins this list as a
    contribution. The card used to carry a built-in copy as well, and the two drew side by side.

    The built-ins are **descriptors in the registry** rather than a bare `ReactNode[]`, so a
    contributed section joins the same list and is drawn by the same order rule. Each carries its
    node rather than a component: a `Component` field would be a fresh closure per render, which is
    a new element *type* and would remount the section -- see `summarySections.ts`.
  */
  /*
    **Goals, Loop and Subagents are drawn only when they have something in them** (owner, 2026-10-01:
    "if goal / loop / subagent are empty, hide this section in the panel").

    This reverses #1063, which showed all three with a quiet "No plan yet" line because the owner had
    asked for the card to be drawn in a brand-new chat. What that produced in practice is a card of
    three empty states in every fresh chat, which is chrome saying nothing three times over - so the
    sections are conditional now and an idle card is a short one. `Shells` and `Sources` were already
    conditional for the same reason; `Outputs` keeps its empty line because a chat that has written
    nothing yet is exactly the case its line is about, and it is the one section whose emptiness is
    the reader's next question.
  */
  const builtinSections: SummarySection[] = [];
  if (hasPlan(board)) {
    builtinSections.push({ kind: "builtin", id: "plan", order: SUMMARY_SECTION_ORDER.plan, node: <PlanSection plan={board.plan!} /> });
  }
  /*
    The loop (#1063), between the plan and the subagents. `AutomationSection` supplies both halves -
    `LoopFacts` for this body, `LoopControls` for the title row - so the facts and the three controls
    are stated once for the card and cannot drift from each other. Absent rather than empty, like the
    two sections beside it.
  */
  if (content.loop !== undefined) {
    builtinSections.push({
      kind: "builtin", id: "loop", order: SUMMARY_SECTION_ORDER.loop,
      node: (
        <LoopSection
          row={content.loop}
          readOnly={readOnly}
          onPause={() => onLoopStatus("paused")}
          onResume={() => onLoopStatus("active")}
          onStop={() => onLoopStatus("cleared")}
        />
      ),
    });
  }
  if (subagents.length > 0) {
    builtinSections.push({
      kind: "builtin", id: "subagents", order: SUMMARY_SECTION_ORDER.subagents,
      node: <SubagentsSection sessionId={sessionId} rows={subagents} onOpen={openSubagentRow} />,
    });
  }
  if (board.shells.length > 0) {
    builtinSections.push({ kind: "builtin", id: "shells", order: SUMMARY_SECTION_ORDER.shells, node: <ShellsSection sessionId={sessionId} rows={board.shells} onOpen={onOpenShell} /> });
  }
  builtinSections.push({
    kind: "builtin", id: "outputs", order: SUMMARY_SECTION_ORDER.outputs,
    node: outputs.length > 0
      ? <OutputsSection sessionId={sessionId} outputs={outputs} onOpenDiff={onOpenDiff} onOpenImage={onOpenImage} />
      : <EmptySection id="outputs" title={t("summary.outputs.title")} line={t("summary.outputs.empty")} />,
  });
  if (servers.length > 0) {
    builtinSections.push({ kind: "builtin", id: "sources", order: SUMMARY_SECTION_ORDER.sources, node: <SourcesSection servers={servers} onOpen={onOpenMcp} /> });
  }
  // Every contributed section after every built-in, per the owner's decided ordering rule.
  const sections = withPluginSections(builtinSections, pluginSections);

  return (
    <div className="relative py-1.5 text-xs">
      <button
        type="button"
        data-testid="summary-close"
        aria-label={t("summary.card.close")}
        onClick={onClose}
        className={cn(
          buttonVariants({ variant: "ghost", size: "icon" }),
          "absolute right-1.5 top-1.5 z-10 h-6 w-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
          FOCUS_RING,
        )}
      >
        <X aria-hidden />
      </button>
      {sections.map((section) => (
        <Fragment key={section.id}>
          {section.kind === "builtin" ? (
            section.node
          ) : (
            <PluginSectionFrame
              pluginId={section.pluginId}
              contributionId={section.contributionId}
              title={section.title}
              icon={section.icon}
              sessionId={sessionId}
              // A section is collapsed only while it still *has* a collapse control. The reader's
              // state is keyed by id and outlives a roster update, so a section re-declared from
              // `compact` to `full` would otherwise stay collapsed with no way back -- the control
              // is gone. Deriving it here keeps the two in step by construction.
              collapsible={section.sizeHint === "compact"}
              collapsed={section.sizeHint === "compact" && collapsedSections.has(section.id)}
              onToggle={() => toggleSection(section.id)}
            />
          )}
        </Fragment>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------------

/** A section with nothing in it yet: its title and one muted line saying so. Never invents a row. */
function EmptySection({ id, title, line }: { id: SummarySectionId; title: string; line: string }) {
  return (
    <Section id={id} title={title}>
      <p data-testid="summary-section-empty" className="px-1 pb-1 text-xs text-muted-foreground">
        {line}
      </p>
    </Section>
  );
}

/**
 * The session's loop (#1063), the `Loop` section.
 *
 * The controls go in `Section`'s **`aside`** — the title row, where Goals keeps its `2/5` — rather
 * than in the body. They wrapped to a second line there: the facts line already fills a 288px card,
 * and a two-button control after it overflowed. On the title row they sit opposite the title, which
 * is also where a reader looks for "act on this section".
 *
 * The body is `LoopFacts`, and the three handlers are `onLoopStatus`'s rather than a direct
 * controller call, so the card stays a view of `content`: see {@link SummaryCardProps.onLoopStatus}.
 */
function LoopSection({ row, readOnly, onPause, onResume, onStop }: { row: LoopRow; readOnly: boolean } & LoopHandlers) {
  const t = useT();
  return (
    <Section
      id="loop"
      title={t("summary.loop.title")}
      aside={readOnly ? undefined : <LoopControls row={row} onPause={onPause} onResume={onResume} onStop={onStop} />}
    >
      <div
        role="note"
        data-testid="summary-loop"
        aria-label={t("session.automation.loopAria")}
        // Wraps: the prompt is a sentence and refuses to fit one line of a 288px card.
        className="flex flex-wrap items-center gap-x-1.5 gap-y-1 px-1 py-1 text-xs"
      >
        <LoopFacts row={row} />
      </div>
    </Section>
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
                  isCurrent ? "text-primary-ink" : "text-muted-foreground",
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
  sessionId,
  rows,
  onOpen,
}: {
  sessionId: string;
  rows: readonly SummarySubagent[];
  onOpen: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  // The section's three states (#1077); the rows themselves are the same list every other subagent
  // surface reads, so the grouping here cannot disagree with the per-turn card about a status.
  const { view, setView } = useSubagentsView(sessionId);
  const groups = useMemo(() => subagentGroups(rows, view), [rows, view]);
  const running = rows.some((row) => row.status === "running");
  const transcripts = useSessionState((s) => s.transcripts);
  /*
    A live elapsed readout, ticking only while something is running (`useNow`). The grouping below
    re-derives from the same `rows`, so an agent that finishes moves into the completed group and
    both controls re-count themselves on that render. Nothing about the counts is stored.
  */
  const now = useNow(running);

  const row = (entry: SummarySubagent): ReactNode => {
    // The child's own activity when its transcript is here and nothing better was reported.
    const childEvents = entry.sessionId === undefined ? undefined : transcripts.get(entry.sessionId);
    const live = entry.status === "running" && childEvents !== undefined ? sessionActivity(childEvents) : undefined;
    const activity = entry.activity ?? (live?.kind === "running" ? describeActivity(t, live) : undefined);
    // A running row has no end yet, so its readout is the clock; a finished one keeps its own.
    const end = entry.endedAt ?? (entry.status === "running" ? new Date(now).toISOString() : undefined);
    const ms = elapsedMs(entry.startedAt, end);
    const status =
      entry.status === "running"
        ? t("session.agent.agentRunning")
        : entry.status === "failed"
          ? t("session.agent.agentFailed")
          : entry.status === "cancelled"
            ? t("session.subagents.statusCancelled")
            : t("summary.subagents.statusDone");
    const meta = [
      ms === undefined || ms < 0 ? undefined : formatElapsed(ms, t),
      entry.tokens === undefined ? undefined : t("summary.subagents.tokens", { count: entry.tokens }),
    ].filter((part): part is string => part !== undefined);
    const childId = entry.sessionId;
    return (
      <Row
        key={entry.key}
        testId="summary-subagent"
        data={{ status: entry.status, ...(childId === undefined ? {} : { "session-id": childId }) }}
        title={t("summary.subagents.open", { name: entry.name })}
        onOpen={childId === undefined ? undefined : () => void onOpen(childId)}
      >
        <StatusDot status={entry.status} label={status} />
        <span className="flex min-w-0 flex-1 flex-col">
          {/* The delegation's description or the child's title — model output, text only. */}
          <span className={cn("truncate", entry.status !== "running" && "text-muted-foreground")}>{entry.name}</span>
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
  };

  const body = (
    <>
      {groups.running.length === 0 ? null : <ul role="list">{groups.running.map(row)}</ul>}
      {groups.done.length === 0 ? null : (
        <ul role="list" data-testid="summary-subagents-done">
          {groups.done.map(row)}
        </ul>
      )}
      {groups.moreRunning === undefined ? null : (
        <MoreAgents
          testId="summary-subagents-more-running"
          label={t("summary.subagents.moreRunning", { count: groups.moreRunning })}
          onClick={() => setView("allRunning")}
        />
      )}
      {groups.moreDone === undefined || groups.next === undefined ? null : (
        <MoreAgents
          testId="summary-subagents-more-done"
          label={t("summary.subagents.moreDone", { count: groups.moreDone })}
          onClick={() => setView(groups.next!)}
        />
      )}
    </>
  );

  return (
    /*
      Drawn only when the session has rows: `SummaryBody` mounts this component for a non-empty
      list and `EmptySection` otherwise, so there is no empty branch here to reach - one was
      written and removed after an outside review pointed out it could never run.

      The unfolded states draw into the card's **own** scroll region rather than a nested one: the
      card surface is already `overflow-y-auto`, and `docs/design-system.md` is explicit that
      nothing *inside* it may scroll - a second box catches the wheel and fights the first. The
      owner's bound is that region, so state three stays scrollable rather than capped: an invented
      row limit would hide agents and leave the two controls' counts lying about what is left.
    */
    <Section id="subagents" title={t("summary.subagents.title")}>
      {body}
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
