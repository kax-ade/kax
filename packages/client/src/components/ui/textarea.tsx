import * as React from "react"

import { cn } from "@/lib/utils"
import { FOCUS_RING } from "./focus.js"

/**
 * The multi-line twin of `Input`: the same slot (an `bg-accent` wash, no edge), the same radius,
 * the same focus ring and disabled state.
 *
 * It exists because each textarea in the app had re-derived that shape on its own and they had
 * drifted: two used the `bg-accent` slot, two a bordered `bg-background` box that no other field in
 * the product draws, and one a `bg-muted/30` tint. A user filling in a question card and then a
 * recovery key saw two different kinds of field for the same kind of thing.
 *
 * Unlike `Input` it does not force `text-base md:text-sm`: the callers are split between prose
 * (notes, answers) and machine text (keys, shares, diagnostics) that is set in `font-mono text-xs`,
 * so the size is left to the call site and defaults to `text-sm`.
 */
const Textarea = React.forwardRef<HTMLTextAreaElement, React.ComponentProps<"textarea">>(
  ({ className, ...props }, ref) => (
    <textarea
      ref={ref}
      className={cn(
        `surface-pop flex min-h-16 w-full rounded-md bg-accent px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50`,
        className,
      )}
      {...props}
    />
  ),
)
Textarea.displayName = "Textarea"

export { Textarea }
