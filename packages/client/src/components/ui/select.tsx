import * as React from "react"
import * as SelectPrimitive from "@radix-ui/react-select"
import { cva, type VariantProps } from "class-variance-authority"
import { Check, ChevronDown, ChevronUp } from "lucide-react"

import { cn } from "@/lib/utils"
import { FOCUS_RING_ALWAYS, FOCUS_RING_INSET } from "./focus.js"
import { EYEBROW } from "./typography.js"

/**
 * Where the menu is, relative to its trigger.
 *
 * Two values rather than Radix's four. `data-side` can say `left` or `right` for a popper in
 * general, but a *Select* is only ever placed above or below its trigger -- and a chevron has no
 * honest answer for a horizontal one, so the type refuses the question instead of the trigger
 * quietly drawing "down" for it. {@link SelectContent} drops those sides rather than reporting
 * them, which leaves the declared direction standing. (Raised by an independent review.)
 */
type SelectSide = "top" | "bottom"

type SelectSideState = {
  /** Where the menu is, or -- before it has ever been opened -- where it is expected to go. */
  side: SelectSide
  /** The side the trigger asked for, which the content passes to Radix as its preference. */
  preferred: SelectSide
  /** Called by the content with the side Radix actually placed it on. */
  report: (side: SelectSide) => void
}

/**
 * **Which way the chevron points is which way the menu opens.**
 *
 * A trigger with a fixed `ChevronDown` is wrong on more than half the pickers in this app: the
 * composer's toolbar sits along the bottom edge of a pane, so its folder/provider/model menus open
 * *upwards*, and the arrow pointed at the floor while the list unrolled towards the ceiling. That
 * reads as a broken control -- the one piece of chrome whose entire job is to say where the list
 * will appear was saying the opposite.
 *
 * Radix cannot answer this from the trigger alone. It stamps `data-side` on the **content**, which
 * lives in a portal on `document.body`, so no CSS selector reaches from there back to the button --
 * hence a context: the content reports the side it landed on, the trigger renders the matching
 * arrow.
 *
 * Two halves, because a menu that has never opened has no `data-side` to read:
 *
 * - `dropUp` on the root is the *declared* direction, and it is load-bearing in both directions at
 *   once -- it seeds the resting chevron **and** becomes the content's `side`, so the two cannot
 *   disagree by construction. A caller that lies about it gets corrected on first open rather than
 *   staying wrong, which is the second half.
 * - The reported side wins once it exists, and it **sticks after close**. Collision flipping is
 *   Radix's own decision and this is the only way to see it, so a menu that had to flip leaves the
 *   arrow pointing where it will reopen instead of resetting to a guess.
 */
const SelectSideContext = React.createContext<SelectSideState>({
  side: "bottom",
  preferred: "bottom",
  report: () => {},
})

const Select = ({
  dropUp = false,
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof SelectPrimitive.Root> & {
  /**
   * Open upwards: for a picker anchored near the bottom of its pane, where there is no room below
   * it. Sets the content's preferred side and the trigger's resting arrow together.
   */
  dropUp?: boolean
}) => {
  /*
    The reported side is stamped with the preference it was reported *under*, so that changing
    `dropUp` discards it. Every call site passes a literal today, but a `placed` that outlived the
    preference would be a trap for the first one that does not: a menu that reported `bottom` would
    keep both the arrow and the content's requested side pointing down, ignoring the root outright
    until something happened to make Radix re-report. (Raised by an independent review.)
  */
  const [placed, setPlaced] = React.useState<{ under: SelectSide; side: SelectSide }>()
  const preferred: SelectSide = dropUp ? "top" : "bottom"
  const report = React.useCallback(
    (side: SelectSide) => setPlaced({ under: preferred, side }),
    [preferred]
  )
  const state = React.useMemo<SelectSideState>(
    () => ({
      side: placed !== undefined && placed.under === preferred ? placed.side : preferred,
      preferred,
      report,
    }),
    [placed, preferred, report]
  )
  return (
    <SelectSideContext.Provider value={state}>
      <SelectPrimitive.Root {...props}>{children}</SelectPrimitive.Root>
    </SelectSideContext.Provider>
  )
}
Select.displayName = "Select"

const SelectGroup = SelectPrimitive.Group

const SelectValue = SelectPrimitive.Value

/**
 * **How to offer "nothing" in a menu whose rows may not be empty.**
 *
 * Radix reserves the empty string: an `Item` may not use it, and on the *root* it is what "nothing
 * is selected" means. Two pickers here have an empty value that is a real choice rather than an
 * absence -- the machine's default model (`""` is `machine.models.write`'s *clear*) and a plugin
 * `select` setting (`""` clears the field) -- so both need a row carrying a value the wire never
 * sees.
 *
 * A bare sentinel string is the obvious answer and it is **wrong**, which is the reason this pair
 * exists. Both lists hold strings from outside this app -- a model id a user typed into machine
 * settings, an option value out of a third-party plugin manifest -- so whatever the sentinel spelled,
 * a real value could spell it too, and then two rows share one value: the trigger shows the wrong
 * one and picking either sends the wrong thing. (Raised by an independent review, which is worth
 * recording because "no id would ever be called that" is exactly the reasoning that fails here.)
 *
 * Prefixing every real value instead makes the collision **impossible** rather than unlikely: every
 * row that carries a value starts with `id:`, {@link NOTHING_ITEM} does not, and no string is both.
 *
 * # A controlled value with no matching row is not merely displayed badly -- it is cleared
 *
 * Worth knowing before adding a third caller, because it is the opposite of what a `<select>` did
 * (which fell back to showing its first option and left the value alone). Radix keeps a hidden
 * native `<select>` for form compatibility and syncs it by assigning the value and dispatching
 * `change`; a value no `<option>` carries lands as `""`, and that arrives back through
 * `onValueChange` as a real edit. So every value the control can hold needs a row -- including a
 * stale one the list no longer offers -- and if that row *arrives with* the value, the transition
 * has to be a mount (a changed `key`) rather than an update, or the sync still wins the race.
 * `PluginStorePage`'s select field is the worked example, comments and all.
 */
const NOTHING_ITEM = "none"

const VALUE_ITEM_PREFIX = "id:"

/** The `SelectItem` value that carries `value`. Never equal to {@link NOTHING_ITEM}. */
function itemForValue(value: string): string {
  return `${VALUE_ITEM_PREFIX}${value}`
}

/**
 * The value a picked row carries, with {@link NOTHING_ITEM} reading back as the empty string.
 *
 * An item that is *neither* -- which means a call site rendered a row without encoding it -- passes
 * through as itself rather than reading as the empty string. That case is unreachable today (Radix
 * can only hand back a value one of this menu's own items carries), but the two consumers write
 * `""` to a machine's configuration as a *clear*, so the wrong failure here is destructive and the
 * right one is a no-op. (Raised by an independent review.)
 */
function valueForItem(item: string): string {
  if (item === NOTHING_ITEM) return ""
  return item.startsWith(VALUE_ITEM_PREFIX) ? item.slice(VALUE_ITEM_PREFIX.length) : item
}

/**
 * Three densities, because a picker is not always a form field.
 *
 * `default` is the stacked-form shape: full width, 9 units tall, body text. `sm` and `xs` are the
 * *inline* shape -- content-width chrome that sits in a toolbar, a table row or a settings line
 * beside its label, which is what the twelve native `<select>`s this component replaced were doing.
 * They carry `w-auto` because an inline control that stretches to its container is the full-width
 * form row again under a different name.
 */
const selectTriggerVariants = cva(
  // `bg-accent` for the same reason as `ui/input.tsx`: a trigger is a field, and the translucent
  // wash is the only fill that stays one step off both surfaces it can land on.
  `surface-pop flex w-full items-center justify-between whitespace-nowrap rounded-md bg-accent shadow-sm data-[placeholder]:text-muted-foreground ${FOCUS_RING_ALWAYS} disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1`,
  {
    variants: {
      size: {
        default: "h-9 px-3 py-2 text-sm",
        sm: "h-8 w-auto gap-1.5 px-2 text-xs",
        xs: "h-7 w-auto gap-1.5 px-2 text-xs",
      },
    },
    defaultVariants: { size: "default" },
  }
)

const SelectTrigger = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> &
    VariantProps<typeof selectTriggerVariants>
>(({ className, children, size, ...props }, ref) => {
  const { side } = React.useContext(SelectSideContext)
  const Chevron = side === "top" ? ChevronUp : ChevronDown
  return (
    <SelectPrimitive.Trigger
      ref={ref}
      className={cn(selectTriggerVariants({ size, className }))}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        {/* Dimmed, and smaller in the inline sizes: a 16px glyph is a quarter of a 28px pill. */}
        <Chevron
          className={cn(
            "shrink-0 opacity-50",
            size === "sm" || size === "xs" ? "h-3.5 w-3.5" : "h-4 w-4"
          )}
        />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  )
})
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName

const SelectScrollUpButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollUpButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollUpButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollUpButton
    ref={ref}
    className={cn(
      "flex cursor-default items-center justify-center py-1",
      className
    )}
    {...props}
  >
    <ChevronUp className="h-4 w-4" />
  </SelectPrimitive.ScrollUpButton>
))
SelectScrollUpButton.displayName = SelectPrimitive.ScrollUpButton.displayName

const SelectScrollDownButton = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.ScrollDownButton>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.ScrollDownButton>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.ScrollDownButton
    ref={ref}
    className={cn(
      "flex cursor-default items-center justify-center py-1",
      className
    )}
    {...props}
  >
    <ChevronDown className="h-4 w-4" />
  </SelectPrimitive.ScrollDownButton>
))
SelectScrollDownButton.displayName =
  SelectPrimitive.ScrollDownButton.displayName

const SelectContent = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = "popper", side, ...props }, ref) => {
  const { preferred, report } = React.useContext(SelectSideContext)
  const watch = React.useRef<MutationObserver | null>(null)
  /*
    **The side is read in the ref callback, not in an effect.**

    An effect here would run exactly once and see nothing. This component is rendered
    unconditionally as a child of `Select`, but the element it describes exists only while the menu
    is *open* -- `SelectPrimitive.Content` returns null otherwise -- and nothing in this wrapper
    depends on the open state, so it never re-renders on open and an effect never runs again. It
    was written that way first and the chevron never moved: measured, `data-side="top"` on the
    content beside a `chevron-down` on the trigger.

    A ref callback has the lifetime that is actually wanted: Radix calls it with the element on
    open and with `null` on close, so the observer is created and torn down with the menu.

    The observer rather than a single read, because `data-side` is not final when the element
    appears: Radix renders the content, measures it, then positions it -- and can *change* the side
    later, when a scroll or a resize moves the trigger enough to flip the collision. A one-shot
    read catches only the frame before the answer.

    Composed with whatever ref the caller passed rather than replacing it: `ForkSessionDialog` and
    the composer both hand Radix their own refs through this component.
  */
  const attach = React.useCallback(
    (element: HTMLDivElement | null) => {
      watch.current?.disconnect()
      watch.current = null
      if (typeof ref === "function") ref(element)
      else if (ref !== null && ref !== undefined) {
        ;(ref as React.MutableRefObject<HTMLDivElement | null>).current = element
      }
      if (element === null) return
      const read = (): void => {
        const placed = element.getAttribute("data-side")
        if (placed === "top" || placed === "bottom") report(placed)
      }
      read()
      const observer = new MutationObserver(read)
      observer.observe(element, { attributes: true, attributeFilter: ["data-side"] })
      watch.current = observer
    },
    [ref, report]
  )
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        ref={attach}
        className={cn(
          "surface-pop relative z-50 max-h-[--radix-select-content-available-height] max-w-[var(--radix-select-content-available-width,calc(100vw-1rem))] min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md bg-popover text-popover-foreground shadow-md data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 origin-[--radix-select-content-transform-origin]",
          position === "popper" &&
            "data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1",
          className
        )}
        position={position}
        /*
          The root's `dropUp`, unless this content overrides it. Only in popper mode: an
          item-aligned menu has no side at all, and passing one would land `side="bottom"` on a div
          as an unknown DOM attribute.
        */
        {...(position === "popper" ? { side: side ?? preferred } : {})}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          className={cn(
            "p-1",
            position === "popper" &&
              "h-[var(--radix-select-trigger-height)] w-full min-w-[var(--radix-select-trigger-width)]"
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  )
})
SelectContent.displayName = SelectPrimitive.Content.displayName

const SelectLabel = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Label>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn(`px-2 py-1.5 ${EYEBROW}`, className)}
    {...props}
  />
))
SelectLabel.displayName = SelectPrimitive.Label.displayName

/**
 * `description` is a **second line in the menu that the trigger does not repeat**, and that is the
 * whole reason it is a prop rather than more `children`.
 *
 * Radix renders the selected item's `ItemText` inside `SelectValue`, so anything passed as children
 * is also what the closed control shows — a one-line pill would grow to carry a whole sentence. This
 * sits outside `ItemText`, so it is visible while the menu is open and nowhere else.
 */
const SelectItem = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item> & { description?: React.ReactNode }
>(({ className, children, description, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      `relative flex w-full cursor-default select-none items-center rounded-sm py-1.5 pl-2 pr-8 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${FOCUS_RING_INSET}`,
      className
    )}
    {...props}
  >
    <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-4 w-4" />
      </SelectPrimitive.ItemIndicator>
    </span>
    {/* The stacking wrapper is unconditional so an undescribed row lays out byte-for-byte as it did:
        one child in a column is one line, and the tick beside it stays centred on it. */}
    {/* Machine and session names need not contain a space; they break rather than widen the menu
        past the viewport, which the content caps at the space Radix says is available. */}
    <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]">
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      {description === undefined ? null : description}
    </span>
  </SelectPrimitive.Item>
))
SelectItem.displayName = SelectPrimitive.Item.displayName

const SelectSeparator = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator
    ref={ref}
    // `bg-border` for `dropdown-menu.tsx`'s reason: a separator is a boundary, and since #513 gave
    // `--muted` the same value as `--popover` a `bg-muted` divider is invisible inside the very
    // panel it divides.
    className={cn("-mx-1 my-1 h-px bg-border", className)}
    {...props}
  />
))
SelectSeparator.displayName = SelectPrimitive.Separator.displayName

export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
  selectTriggerVariants,
  NOTHING_ITEM,
  itemForValue,
  valueForItem,
}
