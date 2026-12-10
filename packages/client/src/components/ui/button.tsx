import * as React from "react"
import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { childRender } from "./render.js"
import { cva, type VariantProps } from "class-variance-authority"

import { cn } from "@/lib/utils"
import { FOCUS_RING } from "./focus.js"

const buttonVariants = cva(
  `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-colors ${FOCUS_RING} disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0`,
  {
    variants: {
      variant: {
        /*
          **Hover darkens; it does not fade.** `hover:bg-primary/90` makes the fill translucent, so
          what it actually does is composite the brand colour *towards whatever is behind it* - and
          on a light page that lightens it. Measured, the white label then fell to 3.81-4.43 against
          the 4.5 body-text floor on hover, on palettes that clear it at rest. The one state where a
          user is definitely looking at the button was its worst.

          Mixing towards black instead moves it the other way in both themes, so the label's contrast
          only ever rises on hover. `shadow` still marks the affordance; the darkening is the
          confirmation.
        */
        default:
          "surface-pop bg-primary text-primary-foreground shadow hover:bg-[color-mix(in_srgb,var(--primary)_88%,#000)] focus-visible:bg-[color-mix(in_srgb,var(--primary)_88%,#000)] active:bg-[color-mix(in_srgb,var(--primary)_78%,#000)]",
        destructive:
          "surface-pop bg-destructive text-destructive-foreground shadow-sm hover:bg-[color-mix(in_srgb,var(--destructive)_88%,#000)] focus-visible:bg-[color-mix(in_srgb,var(--destructive)_88%,#000)] active:bg-[color-mix(in_srgb,var(--destructive)_78%,#000)]",
        // "outline" keeps its name and loses its outline: the variant's job is a button that is
        // present without competing with `default`, and a fill one step off the surface says that
        // as well as a ring did. `bg-accent` rather than `bg-background` because the latter is
        // invisible on a white dialog, which is where most of these sit.
        outline:
          // Its own text colour, not an inherited one: inside a muted container (a placeholder, a
          // note) an inherited `muted-foreground` on `bg-accent` fell below 4.5:1.
          "surface-pop bg-accent text-foreground shadow-sm hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-accent-foreground focus-visible:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] focus-visible:text-accent-foreground active:bg-[color-mix(in_srgb,var(--foreground)_20%,transparent)]",
        secondary:
          "surface-pop bg-secondary text-secondary-foreground shadow-sm hover:bg-secondary/80 focus-visible:bg-secondary/80 active:bg-secondary/70",
        ghost: "hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground active:bg-row-selected active:text-foreground",
        link: "text-primary-ink underline-offset-4 hover:underline focus-visible:underline active:opacity-75",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 rounded-md px-3 text-xs",
        /*
          The inline action in a notice, a banner or a card footer: "Restart", "Dismiss", "Copy".
          These were hand-rolled at every call site as `rounded px-2 py-0.5 text-2xs` (a 20px pill
          with no focus ring and no disabled style), and each notice spelled its hover differently.
          Same height as `SelectTrigger size="xs"`, so a compact button and a compact picker sitting
          side by side line up; 28px also clears the 24px hit-target floor the pills were under.
        */
        xs: "h-7 gap-1.5 rounded-md px-2 text-xs [&_svg]:size-3.5",
        lg: "h-10 rounded-md px-8",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
)

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, children, ...props }, ref) => {
    return (
      <ButtonPrimitive
        render={childRender(asChild, children)}
        nativeButton={!asChild}
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      >{asChild ? undefined : children}</ButtonPrimitive>
    )
  }
)
Button.displayName = "Button"

export { Button, buttonVariants }
