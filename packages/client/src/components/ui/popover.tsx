import * as React from "react";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { useRender } from "@base-ui/react/use-render";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "./focus.js";
import { childRender, useMergedRefs } from "./render.js";
import { dismissCancelled, popupEvent, usePopupRegistration, type PopupEvents } from "./popup-events.js";

const PopoverEvents = React.createContext<React.RefObject<PopupEvents>>({ current: {} });
const AnchorContext = React.createContext<React.RefObject<HTMLElement | null>>({ current: null });
function Popover({ onOpenChange, children, ...props }: Omit<PopoverPrimitive.Root.Props, "onOpenChange"> & { onOpenChange?: (open: boolean) => void }) {
  const events = React.useRef<PopupEvents>({});
  const anchor = React.useRef<HTMLElement | null>(null);
  return <PopoverEvents.Provider value={events}><AnchorContext.Provider value={anchor}><PopoverPrimitive.Root {...props} onOpenChange={(open, details) => {
    if (!open && dismissCancelled(events.current, details)) return;
    onOpenChange?.(open);
  }}>{children}</PopoverPrimitive.Root></AnchorContext.Provider></PopoverEvents.Provider>;
}
const PopoverTrigger = React.forwardRef<HTMLButtonElement, PopoverPrimitive.Trigger.Props & { asChild?: boolean }>(({ className, asChild, children, ...props }, ref) => <PopoverPrimitive.Trigger ref={ref} className={cn(FOCUS_RING, className)} render={childRender(asChild, children)} {...props}>{asChild ? undefined : children}</PopoverPrimitive.Trigger>);
PopoverTrigger.displayName = "PopoverTrigger";
const PopoverAnchor = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement> & { asChild?: boolean }>(({ asChild, children, ...props }, ref) => {
  const anchor = React.useContext(AnchorContext);
  return useRender({ render: childRender(asChild, children), ref: [anchor, ref], props: { ...props, children: asChild ? undefined : children } });
});
PopoverAnchor.displayName = "PopoverAnchor";
type PopoverContentProps = PopoverPrimitive.Popup.Props & PopupEvents & Pick<PopoverPrimitive.Positioner.Props, "side" | "align" | "sideOffset" | "alignOffset" | "collisionPadding"> & {
  /** Position against this instead of the `PopoverAnchor`, e.g. a virtual rect at the window's edge. */
  anchor?: PopoverPrimitive.Positioner.Props["anchor"];
};
const PopoverContent = React.forwardRef<HTMLDivElement, PopoverContentProps>(({
  className, align = "center", sideOffset = 4, side = "bottom", alignOffset, collisionPadding = 8,
  onOpenAutoFocus, onCloseAutoFocus, onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown,
  initialFocus, finalFocus, anchor: anchorOverride, ...props
}, ref) => {
  const anchor = React.useContext(AnchorContext);
  const popup = React.useRef<HTMLDivElement | null>(null);
  const mergedRef = useMergedRefs(popup, ref);
  usePopupRegistration(PopoverEvents, { onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown });
  return <PopoverPrimitive.Portal><PopoverPrimitive.Positioner className="z-50" anchor={anchorOverride ?? (() => anchor.current)} side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding}>
    <PopoverPrimitive.Popup ref={mergedRef}
      initialFocus={initialFocus ?? (() => { const event = popupEvent(document.activeElement, popup.current); onOpenAutoFocus?.(event); return !event.defaultPrevented; })}
      finalFocus={finalFocus ?? (onCloseAutoFocus ? (() => { const event = popupEvent(document.activeElement, popup.current); onCloseAutoFocus?.(event); return !event.defaultPrevented; }) : undefined)}
      className={cn("surface-pop max-h-[var(--available-height)] w-72 overflow-y-auto rounded-md bg-popover p-4 scrollbar-monaco text-popover-foreground shadow-md outline-none origin-[var(--transform-origin)]", className)} {...props} />
  </PopoverPrimitive.Positioner></PopoverPrimitive.Portal>;
});
PopoverContent.displayName = "PopoverContent";
export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
