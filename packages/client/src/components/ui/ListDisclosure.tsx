import type { ComponentPropsWithoutRef } from "react";
import { ChevronRight, Icon, type IconNode } from "lucide-react";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "./focus.js";

/** Put group/disclosure on the heading so sibling actions also reveal the chevron. */
export function DisclosureChevron({ open, className }: { open: boolean; className?: string }) {
  return <ChevronRight aria-hidden data-disclosure-chevron="" className={cn(
    "size-3 shrink-0 opacity-0 group-hover/disclosure:opacity-100 group-focus-visible/disclosure:opacity-100 group-has-[:focus-visible]/disclosure:opacity-100",
    "motion-safe:transition-[opacity,transform] motion-safe:duration-150",
    open && "rotate-90", className,
  )} />;
}

const DOTS: IconNode = [
  ["circle", { cx: "5", cy: "12", r: "1", key: "left" }],
  ["circle", { cx: "15", cy: "12", r: "1", key: "center" }],
  ["circle", { cx: "25", cy: "12", r: "1", key: "right" }],
];

/** One stable-height row for adding another page or toggling the rest of a list. */
export function RevealMoreButton({ label, className, ...button }: Omit<ComponentPropsWithoutRef<"button">, "children"> & { label: string }) {
  return (
    <button type="button" aria-label={label} {...button} className={cn(
      "group/more flex w-full items-center rounded-md py-1.5 pl-[1.875rem] pr-2 text-left text-xs text-muted-foreground hover:bg-accent",
      FOCUS_RING, className,
    )}>
      <span aria-hidden data-reveal-more-content="" className="inline-flex h-4 min-w-0 items-center opacity-60">
        <Icon iconNode={DOTS} viewBox="0 0 30 24" data-reveal-more-rest="" className="h-4 w-5 group-hover/more:hidden group-focus-visible/more:hidden" />
        <span data-reveal-more-label="" className="hidden min-w-0 truncate group-hover/more:block group-focus-visible/more:block">{label}</span>
      </span>
    </button>
  );
}
