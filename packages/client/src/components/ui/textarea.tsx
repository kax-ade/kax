import * as React from "react"

import { cn } from "@/lib/utils"
import { FOCUS_RING_FIELD } from "./focus.js"

/** The multi-line twin of Input, with the same background, border and focus treatment. */
const Textarea = React.forwardRef<HTMLTextAreaElement, React.ComponentProps<"textarea">>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        `flex min-h-16 w-full rounded-sm border border-input bg-background px-2 py-2 text-sm transition-colors placeholder:text-muted-foreground hover:bg-row-hover/50 ${FOCUS_RING_FIELD} disabled:cursor-not-allowed disabled:opacity-50`,
        className,
      )}
      {...props}
    />
  ),
)
Textarea.displayName = "Textarea"

export { Textarea }
