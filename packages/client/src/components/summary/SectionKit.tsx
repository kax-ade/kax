/**
 * The card's presentational kit: one titled section, one row, and the `↓ N more` overflow (#1063).
 *
 * Extracted from `SummaryCard.tsx` when the git sections moved in beside the plan and subagents. Not
 * tidiness for its own sake - the git boundary is meant to be movable wholesale into a plugin
 * (`docs/design-system.md`, "Summary card"), and a plugin cannot import a component that lives
 * inside the card it is plugged into. So the sections share a kit, and the card and the git view
 * both depend on it rather than on each other.
 */

import { ChevronDown, ChevronRight } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING, FOCUS_RING_INSET, FOCUS_RING_ROW } from "../ui/focus.js";
import { useSectionFold } from "./useSummaryPrefs.js";
import type { SummarySectionId } from "./summaryModel.js";

/** Rows a list shows before the Claude CLI's `↓ N more`. */
export const LIST_LIMIT = 5;

/**
 * One titled section of the card, which the reader can fold away by pressing its title.
 *
 * The fold is `useSectionFold`'s: **global, per section id, persisted** (#1077). It used to be
 * drawn open with no control at all, so a reader who did not want the git sections on every chat
 * had no answer but to close the card - and the owner asked for the state to survive the card
 * closing and reopening, which needs somewhere to persist it.
 *
 * The **title is the disclosure**, not a chevron beside it: it is the largest hit target on the row,
 * it is what the reader is looking at, and a section with an empty state ("No plan yet") has a body
 * worth folding away just the same. The chevron is the affordance and is `aria-hidden`, since the
 * button already carries its own name and state.
 */
export function Section({
  id,
  title,
  aside,
  children,
}: {
  id: SummarySectionId;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const { folded, toggle } = useSectionFold(id);
  /*
    **Per instance, not per section id.** The id names the body this button controls, and two open
    cards - buddy mode beside a panel, or two panes of a split - would otherwise write the same
    `summary-section-plan` twice, so each button's `aria-controls` resolved to whichever came first
    in the document. `useId` is React's own answer to exactly that. The *persisted* preference is
    still keyed by the section id, which is what it must be: see `useSectionFold`. An outside
    review caught this.
  */
  const bodyId = `summary-section-${id}-${useId()}`;
  return (
    // Hairline seams between sections, inset like Codex's; none above the first.
    <section
      data-summary-section={id}
      data-folded={folded ? "" : undefined}
      aria-label={title}
      className="mx-3 border-border/60 py-1.5 [&:not(:first-of-type)]:border-t"
    >
      {/*
        `pr-7` keeps the first section's title clear of the close button in the corner. It stays on
        the *button* rather than the heading: the padding is what keeps the hit target off the ✕,
        and moving it to the wrapper would leave the two overlapping again.
      */}
      <h3 className="flex items-baseline gap-2 text-xs font-medium text-muted-foreground">
        <button
          type="button"
          data-testid="summary-section-toggle"
          aria-expanded={!folded}
          aria-controls={folded ? undefined : bodyId}
          onClick={toggle}
          className={cn(
            "flex min-w-0 flex-1 items-baseline gap-1 rounded-sm py-1 pr-7 text-left hover:text-foreground",
            FOCUS_RING_INSET,
          )}
        >
          {/* `mt-px` rather than `items-center`: the heading is baselined, and a centred chevron
              sits a pixel high against the title's cap height. */}
          {folded ? (
            <ChevronRight aria-hidden className="mt-px size-3 shrink-0" />
          ) : (
            <ChevronDown aria-hidden className="mt-px size-3 shrink-0" />
          )}
          <span className="truncate">{title}</span>
        </button>
        {aside}
      </h3>
      {folded ? null : <div id={bodyId}>{children}</div>}
    </section>
  );
}

/**
 * A titled wrapper that folds a run of sections away together (#1157).
 *
 * The owner: "branch + commits + changes should all belong to the 'Git' section ... and can be
 * collapsed together." Before this they were three top-level sections of the card, each folded on
 * its own, and a reader who did not want git on every chat had to fold three rows; the Sections
 * inside keep their own fold as well, so the group is an *outer* disclosure rather than a
 * replacement for the inner ones.
 *
 * It carries the same seam class as {@link Section} so it sits in the card's list as one entry, and
 * it is deliberately **not** a `Section`: a `Section`'s body is leaf content, while this body is a
 * list of sections, and the extra `mx-3` on each of those nests them under the group's title.
 *
 * The fold is the same persisted `useSectionFold`, keyed by the group id -- which is why `id` is a
 * `SummarySectionId` the loader must know, or a stored "folded" for the group would be dropped.
 */
export function SectionGroup({
  id,
  title,
  aside,
  children,
}: {
  id: SummarySectionId;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  const { folded, toggle } = useSectionFold(id);
  const bodyId = `summary-group-${id}-${useId()}`;
  return (
    <section
      data-summary-group={id}
      data-folded={folded ? "" : undefined}
      aria-label={title}
      className="mx-3 border-border/60 py-1.5 [&:not(:first-of-type)]:border-t"
    >
      <h3 className="flex items-baseline gap-2 text-xs font-medium text-muted-foreground">
        <button
          type="button"
          // A distinct testid from `summary-section-toggle`: the group's row is not a section's, and
          // a locator that counted sections must not start counting the group.
          data-testid="summary-group-toggle"
          aria-expanded={!folded}
          aria-controls={folded ? undefined : bodyId}
          onClick={toggle}
          className={cn(
            "flex min-w-0 flex-1 items-baseline gap-1 rounded-sm py-1 pr-7 text-left hover:text-foreground",
            FOCUS_RING_INSET,
          )}
        >
          {folded ? (
            <ChevronRight aria-hidden className="mt-px size-3 shrink-0" />
          ) : (
            <ChevronDown aria-hidden className="mt-px size-3 shrink-0" />
          )}
          <span className="truncate">{title}</span>
        </button>
        {aside}
      </h3>
      {folded ? null : <div id={bodyId}>{children}</div>}
    </section>
  );
}

/**
 * The control that unfolds a list further: "N more running agents", "N more completed agents".
 *
 * Quiet, like the `↓ N more` overflow it sits beside, and a *button* rather than an `aria-expanded`
 * disclosure because it moves a state machine rather than opening a body - the count in its name is
 * the whole of what it promises, and the state it lands in is what actually changes.
 */
export function MoreAgents({
  testId,
  label,
  onClick,
}: {
  testId: string;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        "mt-0.5 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground",
        FOCUS_RING,
      )}
    >
      {label}
    </button>
  );
}

/** A row that is a button when it opens something and a plain line when it does not. */
export function Row({
  testId,
  data,
  title,
  onOpen,
  className,
  ariaCurrent,
  children,
}: {
  testId: string;
  data?: Record<string, string>;
  title?: string;
  onOpen?: (() => void) | undefined;
  /** Extra classes for the row itself, e.g. the Goals list's accent on the current step. */
  className?: string;
  /** `step` on the row the reader should look at now, as the built-in Goals list marks it. */
  ariaCurrent?: "step";
  children: ReactNode;
}) {
  const body = cn("flex w-full min-w-0 items-center gap-2 rounded-sm px-1 py-1 text-left text-xs", className);
  const attrs = Object.fromEntries(Object.entries(data ?? {}).map(([key, value]) => [`data-${key}`, value]));
  if (onOpen === undefined) {
    // The tooltip too: a row that opens nothing is still truncated, and hovering is how its whole
    // text is read.
    return (
      <li
        data-testid={testId}
        {...attrs}
        aria-current={ariaCurrent}
        title={title === undefined ? undefined : truncateForTooltip(title)}
        className={body}
      >
        {children}
      </li>
    );
  }
  return (
    <li aria-current={ariaCurrent}>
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
export function Overflow<T>({ items, render }: { items: readonly T[]; render: (item: T) => ReactNode }) {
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

