/**
 * The card's presentational kit: one titled section, one row, and the `↓ N more` overflow (#1063).
 *
 * Extracted from `SummaryCard.tsx` when the git sections moved in beside the plan and subagents. Not
 * tidiness for its own sake - the git boundary is meant to be movable wholesale into a plugin
 * (`docs/design-system.md`, "Summary card"), and a plugin cannot import a component that lives
 * inside the card it is plugged into. So the sections share a kit, and the card and the git view
 * both depend on it rather than on each other.
 */

import { useState, type ReactNode } from "react";

import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { truncateForTooltip } from "../../lib/tooltip.js";
import { FOCUS_RING, FOCUS_RING_ROW } from "../ui/focus.js";

/** Rows a list shows before the Claude CLI's `↓ N more`. */
export const LIST_LIMIT = 5;

export function Section({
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
export function Row({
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

