import * as React from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { FOCUS_RING_ALWAYS } from "./focus.js";
import { HIT_TARGET_24_POSITIONED } from "./hit-target.js";
import { childRender, useMergedRefs } from "./render.js";
import { dismissCancelled, popupEvent, usePopupRegistration, type PopupEvents } from "./popup-events.js";
import { useT } from "../../i18n/index.js";

const DialogEvents = React.createContext<React.RefObject<PopupEvents>>({ current: {} });
function Dialog({ onOpenChange, children, ...props }: Omit<DialogPrimitive.Root.Props, "onOpenChange"> & { onOpenChange?: (open: boolean) => void }) {
  const events = React.useRef<PopupEvents>({});
  return <DialogEvents.Provider value={events}><DialogPrimitive.Root {...props} onOpenChange={(open, details) => {
    if (!open && dismissCancelled(events.current, details)) return;
    onOpenChange?.(open);
  }}>{children}</DialogPrimitive.Root></DialogEvents.Provider>;
}
const DialogPortal = DialogPrimitive.Portal;
const DialogTrigger = React.forwardRef<HTMLButtonElement, DialogPrimitive.Trigger.Props & { asChild?: boolean }>(
  ({ asChild, children, ...props }, ref) => <DialogPrimitive.Trigger ref={ref} render={childRender(asChild, children)} {...props}>{asChild ? undefined : children}</DialogPrimitive.Trigger>,
);
const DialogClose = React.forwardRef<HTMLButtonElement, DialogPrimitive.Close.Props & { asChild?: boolean }>(
  ({ asChild, children, ...props }, ref) => <DialogPrimitive.Close ref={ref} render={childRender(asChild, children)} {...props}>{asChild ? undefined : children}</DialogPrimitive.Close>,
);
const DialogOverlay = React.forwardRef<HTMLDivElement, DialogPrimitive.Backdrop.Props>(({ className, ...props }, ref) => (
  <DialogPrimitive.Backdrop ref={ref} className={cn("fixed inset-0 z-50 bg-black/80 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 transition-opacity", className)} {...props} />
));

type DialogContentProps = DialogPrimitive.Popup.Props & PopupEvents & { showCloseButton?: boolean; overlayClassName?: string };
const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(({
  className, children, showCloseButton = true, overlayClassName,
  onOpenAutoFocus, onCloseAutoFocus, onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown,
  initialFocus, finalFocus, ...props
}, ref) => {
  const t = useT();
  const popup = React.useRef<HTMLDivElement | null>(null);
  const mergedRef = useMergedRefs(popup, ref);
  usePopupRegistration(DialogEvents, { onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown });
  return <DialogPortal>
    <DialogOverlay className={overlayClassName} />
    <DialogPrimitive.Popup
      ref={mergedRef}
      initialFocus={initialFocus ?? (() => {
        const event = popupEvent(document.activeElement, popup.current);
        onOpenAutoFocus?.(event);
        return !event.defaultPrevented;
      })}
      finalFocus={finalFocus ?? (onCloseAutoFocus ? (() => {
        const event = popupEvent(document.activeElement, popup.current);
        onCloseAutoFocus?.(event);
        return !event.defaultPrevented;
      }) : undefined)}
      data-close={showCloseButton ? "true" : undefined}
      className={cn("surface-pop fixed left-1/2 top-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-full max-w-lg -translate-x-1/2 -translate-y-1/2 gap-4 overflow-y-auto scrollbar-monaco bg-background p-6 shadow-lg duration-200 sm:rounded-lg", className)}
      {...props}
    >
      {children}
      {showCloseButton ? <DialogClose className={cn(`absolute right-4 top-4 rounded-sm opacity-70 transition-[opacity,background-color,color] hover:bg-accent hover:text-foreground hover:opacity-100 focus-visible:bg-accent focus-visible:opacity-100 active:bg-row-selected disabled:pointer-events-none ${HIT_TARGET_24_POSITIONED}`, FOCUS_RING_ALWAYS)}><X className="h-4 w-4" /><span className="sr-only">{t("misc.dialog.close")}</span></DialogClose> : null}
    </DialogPrimitive.Popup>
  </DialogPortal>;
});
DialogContent.displayName = "DialogContent";
const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div className={cn("flex flex-col space-y-1.5 text-center sm:text-left [[data-close=true]_&]:pr-6 max-sm:[[data-close=true]_&]:pl-6", className)} {...props} />;
const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)} {...props} />;
const DialogTitle = React.forwardRef<HTMLHeadingElement, DialogPrimitive.Title.Props>(({ className, ...props }, ref) => <DialogPrimitive.Title ref={ref} className={cn("font-display text-lg font-semibold leading-tight [overflow-wrap:anywhere]", className)} {...props} />);
const DialogDescription = React.forwardRef<HTMLParagraphElement, DialogPrimitive.Description.Props & { asChild?: boolean }>(({ className, asChild, children, ...props }, ref) => <DialogPrimitive.Description ref={ref} render={childRender(asChild, children)} className={cn("text-sm text-muted-foreground", className)} {...props}>{asChild ? undefined : children}</DialogPrimitive.Description>);
export { Dialog, DialogPortal, DialogOverlay, DialogTrigger, DialogClose, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription };
