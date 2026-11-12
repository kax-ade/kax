import * as React from "react";
import { cn } from "@/lib/utils";
import { FOCUS_RING_FIELD } from "./focus.js";
import { Textarea } from "./textarea.js";

/**
 * Read-only command output styled like the editor's text area.
 *
 * Keeping terminal output in a real textarea makes long paths and wrapped lines easy to inspect,
 * while callers can let the element grow to all of the space available to their layout.
 */
export const TerminalOutput = React.forwardRef<HTMLTextAreaElement, Omit<React.ComponentProps<typeof Textarea>, "value"> & {
  value: string;
  "aria-label": string;
}>(({ value, className, onScroll, role, ...props }, ref) => (
  <Textarea
    ref={ref}
    {...(role === undefined ? {} : { role })}
    readOnly
    spellCheck={false}
    value={value}
    onScroll={onScroll}
    {...props}
    className={cn(
      "min-h-32 w-full resize-y overflow-auto rounded-md border border-border/60 bg-muted/40 p-3 font-mono text-xs leading-5 text-foreground",
      FOCUS_RING_FIELD,
      className,
    )}
  />
));
TerminalOutput.displayName = "TerminalOutput";
