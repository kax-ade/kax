import * as React from "react";
import { createPortal } from "react-dom";
import { autoUpdate, flip, offset, shift, size, useFloating } from "@floating-ui/react-dom";

import { cn } from "@/lib/utils";

/**
 * A label that appears over its trigger on hover or keyboard focus (#1079).
 *
 * # Why this is not Radix's `Tooltip`
 *
 * The same argument `ChatList`'s session card makes for hovering a row, one surface down: Radix
 * ships a `Tooltip` and the repo does not depend on it, and its provider and delay-grouping
 * machinery are more than a row of icon buttons needs.
 *
 * What matters is that the label renders through a **portal**, positioned by Floating UI. The
 * transcript is a scroll container inside a card inside a panel, and the sidebar is a VS Code pane,
 * so anything drawn inside a row is clipped by an ancestor's `overflow` the moment it is wider than
 * the gutter -- which is the "tooltip cut off" bug this replaced the `title=` attribute to fix. A
 * portal leaves that clipping chain entirely, and `flip` + `shift` move the box back into the window,
 * including on a narrow pane.
 *
 * # Why not Radix's `Popover` either, which it was
 *
 * `PopoverContent` is a Radix **dismissable layer**, and Radix gives Escape to the topmost layer
 * only, deciding which that is when the layers render. A label open inside *another* popover -- the
 * project card's Pin, reached by keyboard -- was therefore the topmost layer, took the first Escape
 * for itself, and left the card up for a second press; nothing the label did on closing could hand
 * that Escape on, because the card re-arms its listener only after the event has finished. A label
 * is a restatement of its button's name, not a layer anybody perceives, so it is now not one: Floating
 * UI is the positioning Radix's popover used underneath, without the layer on top. Escape closes the
 * label and goes on to whatever it sits in.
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

/** Give paths the full window width before wrapping. */
export function FilePathTooltip({
  label,
  side,
  anchorClassName,
  dismissOnPointerLeave,
  children,
}: Pick<
  TooltipProps,
  "label" | "side" | "anchorClassName" | "dismissOnPointerLeave" | "children"
>) {
  return (
    <Tooltip
      label={label}
      side={side}
      anchorClassName={anchorClassName}
      dismissOnPointerLeave={dismissOnPointerLeave}
      maxWidth={Number.POSITIVE_INFINITY}
      className="[overflow-wrap:anywhere]"
    >
      {children}
    </Tooltip>
  );
}

/** The gap between the control and its label, and the margin it keeps from the window's edge. */
const GAP_PX = 6;
const EDGE_PX = 8;
/** The widest a label grows before it wraps (18rem), if the window has that much room. */
const MAX_WIDTH_PX = 288;

export interface TooltipProps {
  /** The visible text. When undefined or empty (and no `render` is supplied), renders `children` unwrapped. */
  label: string | undefined;
  /**
   * A richer body instead of `label`, called **only while the tooltip is open**, so a caller with
   * many triggers (the transcript's round rail) pays for one body, not one per trigger per render.
   * `label` stays the trigger's own words.
   */
  render?: () => React.ReactNode;
  /** The widest the box grows, if the window has room. */
  maxWidth?: number;
  side?: "top" | "right" | "bottom" | "left";
  className?: string;
  /**
   * Classes for the wrapping span, which is what the label is anchored to.
   *
   * For a control that is **positioned** (`absolute` over its row, as the sidebar's row actions are):
   * the span is in flow and the control is not, so left alone the span is a zero-size box at the end
   * of the row and the label points at nothing. Moving the positioning onto the span makes the span
   * the box, and the control inside it goes back to ordinary flow.
   */
  anchorClassName?: string;
  /** Close on pointer leave even when a click or dialog left focus on the trigger. */
  dismissOnPointerLeave?: boolean;
  /** Keep the label tied to the pointer; focus alone never opens or holds it open. */
  hoverOnly?: boolean;
  /** Keep a rich disclosure open while the pointer enters it, allowing selection and copy. */
  interactive?: boolean;
  /** Size a rich disclosure to its trigger's width, useful for previews that mirror a chat column. */
  matchAnchorWidth?: boolean;
  children: React.ReactNode;
}

export function Tooltip(props: TooltipProps) {
  if ((props.label === undefined || props.label === "") && props.render === undefined) {
    return <>{props.children}</>;
  }
  return <TooltipInner {...props} label={props.label ?? ""} />;
}

function TooltipInner({
  label,
  render,
  maxWidth,
  side = "top",
  className,
  anchorClassName,
  dismissOnPointerLeave = false,
  hoverOnly = false,
  interactive = false,
  matchAnchorWidth = false,
  children,
}: Omit<TooltipProps, "label"> & { label: string }) {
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
  const showTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const anchor = React.useRef<HTMLSpanElement | null>(null);
  const floating = React.useRef<HTMLDivElement | null>(null);

  const { refs, floatingStyles, placement, isPositioned } = useFloating({
    open,
    placement: side,
    // `fixed`, so the label is placed against the viewport and no scrolled ancestor can offset it.
    strategy: "fixed",
    /*
      **`top`/`left`, not a `transform`, and this is the bug it fixes.** The entrance animation
      (`tailwindcss-animate`'s `enter`) animates `transform` from `translate3d(0, 0, 0)`; with Floating
      UI's default inline `transform: translate(x, y)` as the end state, every label slid in from the
      window's top-left corner -- measured: the first frame of every label was at (0, 0), so the left
      rail's labels fell the height of the window. With the position in `top`/`left`, the animation's
      transform is only the few pixels of entrance motion below.
    */
    transform: false,
    middleware: [
      offset(GAP_PX),
      flip({ padding: EDGE_PX }),
      shift({ padding: EDGE_PX }),
      // Match the anchor for wide previews; size ordinary labels to their contents. Both stay
      // within the available viewport width.
      size({
        padding: EDGE_PX,
        apply({ availableWidth, elements, rects }) {
          const limit = maxWidth ?? (matchAnchorWidth ? rects.reference.width : MAX_WIDTH_PX);
          const width = Math.max(0, Math.min(limit, availableWidth));
          elements.floating.style.maxWidth = `${width}px`;
          elements.floating.style.width = matchAnchorWidth ? `${Math.min(width, rects.reference.width)}px` : "";
        },
      }),
    ],
    // Follows the control while it moves -- a row reflowing, a pane being resized under it.
    whileElementsMounted: autoUpdate,
  });

  const { setReference } = refs;
  const setAnchor = React.useCallback(
    (element: HTMLSpanElement | null) => {
      anchor.current = element;
      setReference(element);
    },
    [setReference],
  );

  const clearTimers = React.useCallback(() => {
    clearTimeout(showTimer.current);
    clearTimeout(hideTimer.current);
  }, []);
  // A timer that fires after unmount would set state on a gone component, and the row unmounts
  // whenever the transcript virtualises it away.
  React.useEffect(() => clearTimers, [clearTimers]);

  /*
    Escape closes the label, and **only** the label: nothing is stopped or prevented, so the same
    keypress goes on to dismiss the card, menu or dialog the control sits in -- see the header for why
    that is the point. Listened for while open only, on the window, so it is heard wherever focus is.
  */
  React.useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      clearTimers();
      setOpen(false);
    };
    /*
      A press anywhere else closes it too, focus or not. A control that keeps focus from moving on
      mousedown would otherwise leave `focused` set and the label up after the pointer has gone.
    */
    const onPointerDown = (event: PointerEvent) => {
      if (anchor.current?.contains(event.target as Node) || floating.current?.contains(event.target as Node)) return;
      hovering.current = false;
      focused.current = false;
      clearTimers();
      setOpen(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, clearTimers]);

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
    <>
      {/*
        A span, not the control itself, so this primitive stays one component that any trigger can be
        dropped into without the caller knowing about it. `inline-flex` keeps the box identical to
        the control inside it, so wrapping changes no layout; it is deliberately not `contents`, which
        has no rect to anchor to.
      */}
      <span
        ref={setAnchor}
        // A stable marker for the icon-button guard (`iconButtonTooltips.test.ts`, the e2e twin).
        data-tooltip-anchor=""
        // The label, readable without a hover: what a test or an e2e spec checks the words against.
        data-tooltip-label={label}
        className={cn("inline-flex", anchorClassName)}
        onPointerEnter={() => {
          hovering.current = true;
          openSoon();
        }}
        onPointerLeave={() => {
          hovering.current = false;
          if (dismissOnPointerLeave || hoverOnly) focused.current = false;
          closeIfIdle();
        }}
        // React's `onFocus`/`onBlur` are focusin/focusout, so these fire for the control inside.
        onFocus={(event) => {
          if (hoverOnly) {
            focused.current = false;
            if (!hovering.current) {
              clearTimers();
              setOpen(false);
            }
            return;
          }
          // A pointer-closed dialog restores focus to its opener while the pointer is elsewhere.
          // Opted-in icon labels must not reopen from that mouse-driven focus restoration.
          focused.current = !dismissOnPointerLeave || hovering.current || event.target.matches(":focus-visible");
          // Immediate: a keyboard user who has arrived should not wait out a pointer's delay.
          if (focused.current) openNow();
          else closeIfIdle();
        }}
        onBlur={() => {
          if (hoverOnly) return;
          focused.current = false;
          closeIfIdle();
        }}
      >
        {children}
      </span>
      {open
        ? createPortal(
            <div
              ref={(node) => {
                refs.setFloating(node);
                floating.current = node;
              }}
              onPointerEnter={() => {
                hovering.current = true;
                clearTimers();
              }}
              onPointerLeave={() => {
                hovering.current = false;
                if (dismissOnPointerLeave || hoverOnly) focused.current = false;
                closeIfIdle();
              }}
              /*
                No `aria-describedby` back to the trigger on purpose. Every caller already gives its
                control the same string as its accessible name (or, for a refusal, as its
                description), so pointing at the label would have a screen reader read it twice. The
                tooltip is for the eye; the name is for the ear, and they come from one catalog key.
              */
              role={interactive ? "dialog" : "tooltip"}
              tabIndex={interactive ? 0 : undefined}
              aria-label={interactive ? label : undefined}
              data-tooltip-rich={interactive ? "" : undefined}
              /*
                Where the label actually went, after `flip`: the entrance moves *away from the
                trigger* along that side, so a label beside a rail button eases out to the right,
                one above a button rises, one below drops. A fixed direction would be wrong for every
                label that flipped.
              */
              data-side={placement.split("-")[0]}
              /*
                Unmeasured, Floating UI places the box at (0, 0), so it is transparent until it has
                been measured and the entrance starts then: no frame ever shows it in the corner.
                `opacity`, not `visibility`, which would also take the label out of the
                accessibility tree for that moment.
              */
              data-state={isPositioned ? "open" : "measuring"}
              style={{
                ...(isPositioned ? floatingStyles : { ...floatingStyles, opacity: 0 }),
                "--tooltip-gap": `${GAP_PX}px`,
              } as React.CSSProperties}
              className={cn(
                /*
                  Hoverable for all tooltips (WCAG 1.4.13): moving the pointer from the trigger onto
                  the tooltip keeps it open (e.g., to read or copy a full file path). While
                  unmeasured (`!isPositioned`) it stays `pointer-events-none` so the initial (0, 0)
                  frame never intercepts pointer events; once placed, a transparent `::before`
                  bridge sized to `GAP_PX` spans the trigger-to-tooltip gap so slow pointer movement
                  between them does not drop hover.
                */
                "surface-pop z-50 w-max min-w-0 text-2xs",
                isPositioned ? "pointer-events-auto select-text" : "pointer-events-none",
                "before:absolute before:content-['']",
                "data-[side=top]:before:inset-x-0 data-[side=top]:before:-bottom-[var(--tooltip-gap)] data-[side=top]:before:h-[var(--tooltip-gap)]",
                "data-[side=bottom]:before:inset-x-0 data-[side=bottom]:before:-top-[var(--tooltip-gap)] data-[side=bottom]:before:h-[var(--tooltip-gap)]",
                "data-[side=right]:before:inset-y-0 data-[side=right]:before:-left-[var(--tooltip-gap)] data-[side=right]:before:w-[var(--tooltip-gap)]",
                "data-[side=left]:before:inset-y-0 data-[side=left]:before:-right-[var(--tooltip-gap)] data-[side=left]:before:w-[var(--tooltip-gap)]",
                "rounded-md bg-popover px-2 py-1 text-popover-foreground shadow-md",
                /*
                  The entrance: a 4px ease-out from the trigger, a slight zoom and a fade, quick
                  enough to read as the label arriving rather than travelling. Reduced motion keeps
                  the fade and drops the movement.

                  The timing is set on the **animation** alone. Tailwind's `duration-150` also sets
                  `transition-duration`, and with the default `transition-property: all` that made
                  `top`/`left` transition from Floating UI's unmeasured (0, 0) - the corner slide
                  again, by a second route.
                */
                isPositioned && [
                  "animate-in fade-in-0 [animation-duration:150ms] [animation-timing-function:cubic-bezier(0.16,1,0.3,1)]",
                  "motion-safe:zoom-in-95",
                  "motion-safe:data-[side=top]:slide-in-from-bottom-1 motion-safe:data-[side=bottom]:slide-in-from-top-1",
                  "motion-safe:data-[side=right]:slide-in-from-left-1 motion-safe:data-[side=left]:slide-in-from-right-1",
                ],
                className,
              )}
            >
              {render === undefined ? label : render()}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
