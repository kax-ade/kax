import * as React from "react";

export type PopupEvent = {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  defaultPrevented: boolean;
  preventDefault: () => void;
};
export type PopupEvents = {
  onOpenAutoFocus?: (event: PopupEvent) => void;
  onCloseAutoFocus?: (event: PopupEvent) => void;
  onPointerDownOutside?: (event: PopupEvent) => void;
  onFocusOutside?: (event: PopupEvent) => void;
  onInteractOutside?: (event: PopupEvent) => void;
  onEscapeKeyDown?: (event: PopupEvent) => void;
};

export function popupEvent(target: EventTarget | null, currentTarget: EventTarget | null = null): PopupEvent {
  const event: PopupEvent = { target, currentTarget, defaultPrevented: false, preventDefault: () => { event.defaultPrevented = true; } };
  return event;
}

/** Preserve caller cancellation when Base UI reports a dismissal reason on the root. */
export function dismissCancelled(handlers: PopupEvents, details: { reason: string; event: Event; cancel: () => void }) {
  const target = details.reason === "focus-out" && details.event instanceof FocusEvent
    ? details.event.relatedTarget ?? details.event.target
    : details.event.target;
  const event = popupEvent(target);
  if (details.reason === "outside-press") handlers.onPointerDownOutside?.(event);
  if (details.reason === "focus-out") handlers.onFocusOutside?.(event);
  if (details.reason === "escape-key") handlers.onEscapeKeyDown?.(event);
  if (details.reason === "outside-press" || details.reason === "focus-out") handlers.onInteractOutside?.(event);
  if (event.defaultPrevented) details.cancel();
  return event.defaultPrevented;
}

export function usePopupRegistration(context: React.Context<React.RefObject<PopupEvents>>, handlers: PopupEvents) {
  const registry = React.useContext(context);
  React.useLayoutEffect(() => {
    registry.current = handlers;
    return () => { registry.current = {}; };
  });
}
