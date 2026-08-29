import * as React from "react"

import { cn } from "@/lib/utils"
import { FOCUS_RING } from "./focus.js"

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  ({ className, type, ...props }, ref) => {
    return (
      <input
        type={type}
        className={cn(
          // No edge: a field is a *slot*, drawn by its fill rather than by a ring. `bg-accent` is
          // the one token that can do this in a primitive, because it is the only translucent one -
          // an 8% foreground wash composites over whatever surface the field is dropped onto, so it
          // reads as one step in from a white dialog and one step in from a grey card without the
          // component having to know which it is. When this was written the alternative was worse
          // than merely wrong: an opaque `bg-muted` was correct on the window and *invisible* on a
          // card, being the same colour. #513 fixed that half - `--muted` is now a measured step off
          // both - and the argument for the wash survives it, because "visible on both" is not
          // "one step in from both". An opaque token is one step from the surface it was measured
          // against and two from the other; a field that reads as a deeper slot in a dialog would
          // read as a shallower one on a card.
          `flex h-9 w-full rounded-md bg-accent px-3 py-1 text-base shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-50 md:text-sm`,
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
