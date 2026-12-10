/**
 * The card's presentational kit: a titled section, a row, and a shared list overflow control.
 *
 * Extracted from `SummaryCard.tsx` when the git sections moved in beside the plan and subagents. Not
 * tidiness for its own sake - the git boundary is meant to be movable wholesale into a plugin
 * (`docs/design-system.md`, "Summary card"), and a plugin cannot import a component that lives
 * inside the card it is plugged into. So the sections share a kit, and the card and the git view
 * both depend on it rather than on each other.
 */

import { createContext, useContext, useId, useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING_INSET, FOCUS_RING_ROW } from "../ui/focus.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { DisclosureChevron, RevealMoreButton } from "../ui/ListDisclosure.js";
import { Tooltip } from "../ui/tooltip.js";
import { useSectionFold } from "./useSummaryPrefs.js";
import type { SummarySectionId } from "./summaryModel.js";

/** Number of rows visible before the overflow control. */
export const LIST_LIMIT = 5;

const NestedSection = createContext(false);

export const SUMMARY_SECTION_DIVIDER = "mx-3 border-t border-border/60 py-1.5";

export function SectionHeading({ title, leading, aside, open, bodyId, toggle, testId, ariaLabel, nested = false }: {
  title: string;
  leading?: ReactNode;
  aside?: ReactNode;
  open?: boolean;
  bodyId?: string;
  toggle?: () => void;
  testId?: string;
  ariaLabel?: string;
  nested?: boolean;
}) {
  const Heading = nested ? "h4" : "h3";
  return (
    <Heading aria-label={title} className={cn("group/disclosure relative flex items-center gap-1 text-xs font-medium text-muted-foreground", toggle && "pr-4")}>
      {toggle ? <button type="button" data-testid={testId} aria-label={ariaLabel} aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={toggle}
        className={cn("flex min-w-0 flex-1 items-center gap-1.5 rounded-sm py-1 text-left hover:text-foreground after:absolute after:inset-y-0 after:right-0 after:w-4", FOCUS_RING_INSET)}>
        {leading}
        <span className="truncate">{title}</span>
        <DisclosureChevron open={open === true} className="pointer-events-none absolute right-0" />
      </button> : <span className="flex min-w-0 flex-1 items-center gap-1.5 py-1">{leading}<span className="truncate">{title}</span></span>}
      {aside}
    </Heading>
  );
}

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
  className,
  flat,
  animateResize,
}: {
  id: SummarySectionId;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  flat?: boolean;
  animateResize?: boolean;
}) {
  const { folded, toggle } = useSectionFold(id);
  const nested = useContext(NestedSection);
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
    <section
      data-summary-section={id}
      data-panel-flat-section={flat ? "" : undefined}
      data-folded={folded ? "" : undefined}
      aria-label={title}
      className={cn(nested ? "border-border/50 py-1 [&:not(:first-child)]:border-t" : SUMMARY_SECTION_DIVIDER, className)}
    >
      <SectionHeading title={title} aside={aside} nested={nested} testId="summary-section-toggle" open={!folded} bodyId={bodyId} toggle={toggle} />
      <DisclosureBody id={bodyId} open={!folded} animateResize={animateResize ?? false}>{children}</DisclosureBody>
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
 * list of sections whose headings align with the group's title.
 *
 * The fold is the same persisted `useSectionFold`, keyed by the group id -- which is why `id` is a
 * `SummarySectionId` the loader must know, or a stored "folded" for the group would be dropped.
 */
export function SectionGroup({
  id,
  title,
  aside,
  children,
  first = false,
}: {
  id: SummarySectionId;
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  first?: boolean;
}) {
  const { folded, toggle } = useSectionFold(id);
  const bodyId = `summary-group-${id}-${useId()}`;
  return (
    <section
      data-summary-group={id}
      data-folded={folded ? "" : undefined}
      aria-label={title}
      className={cn(SUMMARY_SECTION_DIVIDER, first && "border-t-0")}
    >
      <SectionHeading title={title} aside={aside} testId="summary-group-toggle" open={!folded} bodyId={bodyId} toggle={toggle} />
      <DisclosureBody id={bodyId} open={!folded}><NestedSection.Provider value>{children}</NestedSection.Provider></DisclosureBody>
    </section>
  );
}

/**
 * The control that unfolds a list further: "N more running agents", "N more completed agents".
 *
 * Like the generic overflow control, but a *button* rather than an `aria-expanded`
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
  return <RevealMoreButton label={label} className="pl-0" data-testid={testId} onClick={onClick} />;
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
  const tooltip = title === undefined ? undefined : truncateForTooltip(title);
  if (onOpen === undefined) {
    // The tooltip too: a row that opens nothing is still truncated, and hovering is how its whole
    // text is read.
    return (
      <li
        data-testid={testId}
        {...attrs}
        aria-current={ariaCurrent}
        className={body}
      >
        <Tooltip label={tooltip} anchorClassName="flex w-full min-w-0 items-center gap-2">
          {children}
        </Tooltip>
      </li>
    );
  }
  return (
    <li aria-current={ariaCurrent}>
      <Tooltip label={tooltip} anchorClassName="flex w-full min-w-0">
        <button
          type="button"
          data-testid={testId}
          {...attrs}
          onClick={onOpen}
          className={cn(body, "hover:bg-accent", FOCUS_RING_ROW)}
        >
          {children}
        </button>
      </Tooltip>
    </li>
  );
}

/** The first {@link LIST_LIMIT} rows followed by an animated disclosure for the rest. */
export function Overflow<T>({ items, render }: { items: readonly T[]; render: (item: T) => ReactNode }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const bodyId = useId();
  const hidden = items.length - LIST_LIMIT;
  return (
    <>
      <ul role="list">{items.slice(0, LIST_LIMIT).map(render)}</ul>
      {hidden > 0 ? <>
        <DisclosureBody id={bodyId} open={all}><ul role="list">{items.slice(LIST_LIMIT).map(render)}</ul></DisclosureBody>
        <RevealMoreButton label={all ? t("summary.card.less") : t("summary.card.more", { count: hidden })} className="pl-0"
          data-testid="summary-more" aria-expanded={all} aria-controls={all ? bodyId : undefined} onClick={() => setAll((was) => !was)} />
      </> : null}
    </>
  );
}

