import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";

import { cn } from "@/lib/utils";

/**
 * A label that appears over its trigger on hover or keyboard focus (#1079).
 *
 * # Why this is not Radix's `Tooltip`
 *
 * The same argument `ChatList`'s session card makes for hovering a row, one surface down: Radix
 * ships a `Tooltip` and the repo does not depend on it, and adding a primitive for one surface is a
 * poor trade against `Popover` plus an anchor, which is already here. The visible difference is the
 * provider and the delay-grouping machinery, neither of which a two-button row needs.
 *
 * What that buys, and why it is not merely "one less dependency": `PopoverContent` renders through
 * a **portal** with Floating UI underneath it. The transcript is a scroll container inside a card
 * inside a panel, so anything drawn inside the action row is clipped by an ancestor's `overflow` the
 * moment it is wider than the gutter -- which is the "tooltip cut off" bug this replaces the `title=`
 * attribute with, not a fix for it. A portal leaves that clipping chain entirely, and `side` +
 * `collisionPadding` hand Radix the job of flipping and shifting the box back into the window --
 * including on a narrow pane, and when the action row wraps under a long prompt.
 *
 * # Why the delay is asymmetric
 *
 * `SHOW_DELAY_MS` is long enough that sweeping the pointer across a row of controls does not strobe
 * labels at every button it crosses; `HIDE_DELAY_MS` is short, because a tooltip that outstays the
 * pointer is the same flicker seen from the other end. A **focus** is not a sweep, so it opens
 * immediately: a keyboard user who has already arrived should not be made to wait out a delay that
 * exists to disambiguate a moving pointer.
 *
 * The pointer case needs no suppression on click: to click these buttons the pointer is already over
 * them, so hover has opened the label anyway.
 */
export const TOOLTIP_SHOW_DELAY_MS = 400;
export const TOOLTIP_HIDE_DELAY_MS = 80;

export function Tooltip({
  label,
  side = "top",
  className,
  children,
}: {
  /** The visible text. Callers pass an existing catalog value; this adds no strings of its own. */
  label: string;
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  /*
    **Hover and focus are tracked separately, and the label is held while *either* is present.**

    They are not two spellings of one "engaged" flag: a pointer that arrives over a focused control
    and then leaves is not the user asking the label to go away -- they are still on the control, by
    keyboard, and the label would vanish under a pointer that merely passed through. Whichever they
    used to get there has to keep it.
  */
  const hovering = React.useRef(false);
  const focused = React.useRef(false);
  /** The span the control lives in: what the label is anchored to, and what is "inside" for dismissal. */
  const anchorRef = React.useRef<HTMLSpanElement>(null);
  const showTimer = React.useRef<ReturnType<typeof setTimeout>>();
  const hideTimer = React.useRef<ReturnType<typeof setTimeout>>();

  const clearTimers = React.useCallback(() => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
  }, []);
  // A timer that fires after unmount would set state on a gone component, and the row unmounts
  // whenever the transcript virtualises it away.
  React.useEffect(() => clearTimers, [clearTimers]);

  const openNow = () => {
    clearTimers();
    setOpen(true);
  };
  const openSoon = () => {
    clearTimers();
    showTimer.current = setTimeout(() => setOpen(true), TOOLTIP_SHOW_DELAY_MS);
  };

  /** Close after the quick delay -- unless the other channel is still holding the label up. */
  const closeIfIdle = () => {
    if (hovering.current || focused.current) return;
    clearTimers();
    hideTimer.current = setTimeout(() => setOpen(false), TOOLTIP_HIDE_DELAY_MS);
  };

  return (
    <PopoverPrimitive.Root
      open={open}
      /*
        Escape and a genuine outside interaction close **outright**, not through `closeIfIdle`: they
        arrive while the control still holds focus, so the idle check would read them as "still
        engaged" and refuse, and Escape would silently do nothing on a focused button.
      */
      onOpenChange={(next) => {
        clearTimers();
        setOpen(next);
      }}
    >
      {/*
        A span, not the button itself, so this primitive stays one component that any trigger can
        be dropped into without the caller knowing about it -- and `Slot` here still merges the
        anchor's ref onto whatever it wraps, which is what Radix positions against. `inline-flex`
        keeps the box identical to the control inside it, so wrapping changes no layout; it is
        deliberately not `contents`, which has no rect for Radix to anchor to.
      */}
      <PopoverPrimitive.Anchor asChild>
        <span
          ref={anchorRef}
          className="inline-flex"
          onPointerEnter={() => {
            hovering.current = true;
            openSoon();
          }}
          onPointerLeave={() => {
            hovering.current = false;
            closeIfIdle();
          }}
          // React's `onFocus`/`onBlur` are focusin/focusout, so these fire for the button inside.
          onFocus={() => {
            focused.current = true;
            // Immediate: a keyboard user who has arrived should not wait out a pointer's delay.
            openNow();
          }}
          onBlur={() => {
            focused.current = false;
            closeIfIdle();
          }}
        >
          {children}
        </span>
      </PopoverPrimitive.Anchor>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          /*
            `role="tooltip"`, replacing the `role="dialog"` `PopoverContent` would otherwise draw.
            Radix writes `role` before spreading the content's own props, so this wins.

            No `aria-describedby` back to the trigger on purpose. Every caller already gives its
            control the same string as its accessible name, so describing it with the tooltip would
            have a screen reader read the label twice. The tooltip is for the eye; the name is for
            the ear, and they come from one catalog key.
          */
          role="tooltip"
          side={side}
          sideOffset={6}
          collisionPadding={8}
          /*
            **Focus landing on our own control must not count as "outside".**

            Radix exempts that case for a `PopoverTrigger`, by testing the event target against its
            own trigger ref (`onInteractOutside`, in `@radix-ui/react-popover`). We use `Anchor`
            instead -- a `Trigger` would claim the button's click, which belongs to Copy/Branch -- and
            an `Anchor` leaves that ref null, so the exemption never applies and Radix reads *tabbing
            onto the very control the label belongs to* as an interaction outside. The label then
            closed while both hover and focus were still active, which is the one ordering the
            delay/independence logic cannot recover from.

            So the exemption is restored here against our own ref. It is deliberately narrow: only
            interactions *inside* the control are stopped, so Escape and a real click away still
            dismiss through `onOpenChange` above.
          */
          onInteractOutside={(event) => {
            if (anchorRef.current?.contains(event.target as Node)) event.preventDefault();
          }}
          /*
            Focus stays where the user put it. Without these two, opening would move focus into the
            label (Radix's focus scope focuses the content on mount) and closing would pull it back
            to the trigger -- so a keyboard user tabbing across the row would be dragged backwards
            off the control they had just reached.
          */
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          className={cn(
            /*
              `pointer-events-none`, which is a deliberate trade rather than an oversight.

              WCAG 1.4.13 asks that content shown on hover be reachable by the pointer, and this
              label is not. It is rejected here because the label is a **restatement, not a
              disclosure**: every caller gives its control the same string as its accessible name, so
              nothing is available only by hovering -- unlike a hover card, which is why `ChatList`'s
              session card is a popover the pointer can enter. Making this one interactive would put a
              `z-50` box 6px above the trigger between the pointer and the button beside it, where it
              would swallow that button's click.

              Turned on, it would also flicker: a label that can sit under the pointer takes the
              hover off the trigger, which closes it, which puts the pointer back on the trigger.
            */
            "surface-pop pointer-events-none z-50 w-max min-w-0 text-2xs",
            // Shrink to fit the text, but never past what the window can show: on a narrow pane the
            // label wraps rather than running off the edge. The same
            // `--radix-popover-content-available-*` var the shared popover bounds its height with.
            "max-w-[min(18rem,var(--radix-popover-content-available-width))]",
            "rounded-md bg-popover px-2 py-1 text-popover-foreground shadow-md",
            "data-[state=open]:animate-in data-[state=open]:fade-in-0",
            className,
          )}
        >
          {label}
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
