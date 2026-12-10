import * as React from "react"

import { cn } from "@/lib/utils"
import { FOCUS_RING_FIELD } from "./focus.js"

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        /*
          Not one of the 23 call sites is prose: they hold machine names, base URLs, filesystem
          paths, model ids, workspace names, passwords. A red squiggle under `gpt-5.6-sol` or
          `/home/me/src` is noise on every one of them, so the primitive says so once instead of
          each field remembering to. It sits before the spread, so a caller that ever does want a
          spell-checked field just passes `spellCheck`.

          `autoComplete` deliberately gets no default here. "Off for everything" reads like the
          matching tidy-up and is the opposite: this primitive is what draws the sign-in email and
          password fields, and those need real tokens (`username`, `current-password`) for a
          password manager to fill them at all. They already carry them; a blanket default would
          have quietly overridden exactly the fields that must not be off.
        */
        spellCheck={false}
        className={cn(
        `flex h-8 w-full rounded-sm border border-input bg-background px-2 py-1 text-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground hover:bg-row-hover/50 ${FOCUS_RING_FIELD} disabled:cursor-not-allowed disabled:opacity-50`,
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }
)
Input.displayName = "Input"

export { Input }
