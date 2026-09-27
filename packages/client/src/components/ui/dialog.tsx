import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { X } from "lucide-react"

import { cn } from "@/lib/utils"
import { FOCUS_RING_ALWAYS } from "./focus.js"
import { HIT_TARGET_24_POSITIONED } from "./hit-target.js"
import { useT } from "../../i18n/index.js";

const Dialog = DialogPrimitive.Root

const DialogTrigger = DialogPrimitive.Trigger

const DialogPortal = DialogPrimitive.Portal

const DialogClose = DialogPrimitive.Close

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-black/80  data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
}

/**
 * **Closing a dialog used to dump focus on `<body>`, and this is the whole reason it did.**
 *
 * Measured on Settings, the spawn dialog and the sign-in dialog: open one, press `Escape`, and at
 * +150 ms `document.activeElement === document.body`. The next `Tab` landed on **Disconnect** - the
 * first stop in the document - so answering a dialog threw a keyboard user to the top of the app,
 * nowhere near the control they opened it from.
 *
 * The cause is a collision between two Radix layers, and it is invisible from any single caller.
 * `FocusScope` records the element that had focus and restores it on unmount, correctly; but
 * `DialogContentModal` supplies its own `onCloseAutoFocus` that does
 * `event.preventDefault(); context.triggerRef.current?.focus()` - which **cancels** that restore and
 * substitutes a focus call on the trigger. Every dialog in this app is opened by a controlled `open`
 * prop with no `<DialogTrigger>` (see `Modal.tsx`), so `triggerRef.current` is `null` and the
 * substitute is a no-op. Radix's own restore is prevented; nothing replaces it.
 *
 * So the wrapper does it, and does it **here** rather than per caller: the defect is a property of
 * this component, and a fix repeated at eight call sites is a fix missing from the ninth.
 *
 * - `onOpenAutoFocus` is where the opener is captured. It fires from `FocusScope`'s mount effect
 *   *before* focus is moved into the dialog (`focusFirst` runs only if the event was not prevented),
 *   so `document.activeElement` there is still the control that opened this. A `useEffect` in this
 *   component could not be used: child effects run first, so by the time one ran the dialog would
 *   already hold focus - and this component stays mounted across open/close, so reading it once at
 *   first render would capture whatever had focus when the *page* loaded.
 * - `onCloseAutoFocus` restores it. It has to `preventDefault()` to stop Radix's no-op running after
 *   it (`composeEventHandlers` skips the internal handler when the event is prevented), which means
 *   it takes on the whole job - hence the `isConnected` check before claiming it.
 *
 * When there is nothing usable to go back to - the opener was unmounted by the dialog's own action,
 * or focus was on `<body>` to begin with - it deliberately does **not** prevent the default and
 * leaves today's behaviour alone. Restoring focus to a detached node is not an improvement on
 * `<body>`, and guessing a different destination would move focus somewhere the user never was.
 *
 * The `DropdownMenu` used by the project switcher was measured restoring correctly and is untouched:
 * this is specific to Dialog, because it is Dialog that overrides the restore.
 */
function composeHandlers<E extends { defaultPrevented: boolean }>(
  theirs: ((event: E) => void) | undefined,
  ours: (event: E) => void,
): (event: E) => void {
  return (event) => {
    theirs?.(event)
    if (!event.defaultPrevented) ours(event)
  }
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(({ className, children, showCloseButton = true, onOpenAutoFocus, onCloseAutoFocus, ...props }, ref) => {
  const t = useT()
  const opener = React.useRef<HTMLElement | null>(null)
  return (
  <DialogPortal>
    <DialogOverlay />
    <DialogPrimitive.Content
      ref={ref}
      data-close={showCloseButton ? "true" : undefined}
      /*
        Capture runs **first and unconditionally**, ahead of any handler the caller passed. Noting
        where focus came from is not a "default action" a caller could sensibly cancel, and a caller
        that prevents this event to focus a field of its own - a legitimate thing to do - would
        otherwise silently opt out of ever getting focus back.
      */
      onOpenAutoFocus={(event) => {
        const active = document.activeElement
        // `<body>` is "nobody was anywhere", which is not somewhere to return to.
        opener.current = active instanceof HTMLElement && active !== document.body ? active : null
        onOpenAutoFocus?.(event)
      }}
      onCloseAutoFocus={composeHandlers(onCloseAutoFocus, (event) => {
        /*
          **Not cleared here.** It used to be, and that had one reachable failure: under StrictMode -
          and on any other path where `FocusScope` runs its unmount cleanup without a matching mount
          event, since the mount event is skipped when focus is already inside the container - the
          close handler would fire once, blank the opener, and the *real* close would then find
          nothing to restore. Leaving it is safe because every genuine open overwrites it, and a
          slightly stale opener is a better answer than `<body>` in every case where the two differ.
        */
        /*
          **A dialog opened from a dropdown menu item needs nothing extra here, and that is measured
          rather than assumed.** The worry was that the menu unmounts the item on its way out, so the
          opener would be gone by close time and focus would land on `<body>`. It does not: Radix's
          menu restores focus to its *trigger* as it closes, before this dialog's open handler runs,
          so the opener captured above is the trigger - an element that outlives the menu.

          A `returnFocusTo` escape hatch was built for this and then removed, because the e2e passed
          identically with and without it. `e2e/dialog-focus.spec.ts` keeps the menu case so the
          claim stays checked; a mechanism nothing needs is a mechanism nobody maintains.
        */
        const target = opener.current
        if (target === null || !target.isConnected) return
        event.preventDefault()
        target.focus()
      })}
      className={cn(
        /*
          **Bounded, and scrolls inside itself.** A dialog is `fixed` and centred, so content taller
          than the window - a recovery ceremony with several shares, a target list with many plugins -
          pushed its own buttons off both edges, and the page under a modal cannot scroll to reach
          them. `100dvh - 2rem` keeps a margin of backdrop above and below; a caller that lays out its
          own scrolling body still overrides both classes through `cn`.
        */
        "surface-pop fixed left-[50%] top-[50%] z-50 grid max-h-[calc(100dvh-2rem)] w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 overflow-y-auto scrollbar-monaco bg-background p-6 shadow-lg duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%] sm:rounded-lg",
        className
      )}
      {...props}
    >
      {children}
      {showCloseButton ? (
        <DialogPrimitive.Close className={cn(`absolute right-4 top-4 rounded-sm opacity-70 transition-opacity hover:opacity-100 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground ${HIT_TARGET_24_POSITIONED}`, FOCUS_RING_ALWAYS)}>
          <X className="h-4 w-4" />
          <span className="sr-only">{t("misc.dialog.close")}</span>
        </DialogPrimitive.Close>
      ) : null}
    </DialogPrimitive.Content>
  </DialogPortal>
  )
})
DialogContent.displayName = DialogPrimitive.Content.displayName

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      // Clear of the close control, which is absolute in the corner: a long title ran underneath it.
      // Only when the dialog has one (`data-close` on the content), and symmetric while the header is
      // centred on narrow screens, so a centred title stays centred.
      "flex flex-col space-y-1.5 text-center sm:text-left [[data-close=true]_&]:pr-6 max-sm:[[data-close=true]_&]:pl-6",
      className
    )}
    {...props}
  />
)
DialogHeader.displayName = "DialogHeader"

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn(
      // `gap-2` rather than `sm:space-x-2`: the stacked (narrow) layout had no spacing at all.
      "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = "DialogFooter"

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      // The display face, as every page title is (`PAGE_TITLE`): a dialog title heads a surface.
      // `overflow-wrap:anywhere`: a title often names a machine or folder, which need not contain a
      // space to break at. `leading-tight` rather than `none`, so a title that wraps has room to.
      "font-display text-lg font-semibold leading-tight tracking-tight [overflow-wrap:anywhere]",
      className
    )}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
}
