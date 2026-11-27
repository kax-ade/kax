import * as React from "react";
import { Menu } from "@base-ui/react/menu";
import { Separator } from "@base-ui/react/separator";
import { Check, ChevronRight, Circle } from "lucide-react";
import { cn } from "@/lib/utils";
import { FOCUS_RING, FOCUS_RING_INSET } from "./focus.js";
import { EYEBROW } from "./typography.js";
import { childRender } from "./render.js";
import { dismissCancelled, popupEvent, usePopupRegistration, type PopupEvents } from "./popup-events.js";

const MenuEvents = React.createContext<React.RefObject<PopupEvents>>({ current: {} });
const ItemCancellation = React.createContext<React.RefObject<boolean>>({ current: false });
function DropdownMenu({ onOpenChange, children, ...props }: Omit<Menu.Root.Props, "onOpenChange"> & { onOpenChange?: (open: boolean) => void }) {
  const events = React.useRef<PopupEvents>({});
  const itemCancellation = React.useRef(false);
  return <MenuEvents.Provider value={events}><ItemCancellation.Provider value={itemCancellation}><Menu.Root {...props} onOpenChange={(open, details) => {
    if (!open && details.reason === "item-press" && itemCancellation.current) { itemCancellation.current = false; details.cancel(); return; }
    if (!open && dismissCancelled(events.current, details)) return;
    onOpenChange?.(open);
  }}>{children}</Menu.Root></ItemCancellation.Provider></MenuEvents.Provider>;
}
const DropdownMenuTrigger = React.forwardRef<HTMLButtonElement, Menu.Trigger.Props & { asChild?: boolean }>(({ className, asChild, children, ...props }, ref) => <Menu.Trigger ref={ref} className={cn(FOCUS_RING, className)} render={childRender(asChild, children)} {...props}>{asChild ? undefined : children}</Menu.Trigger>);
DropdownMenuTrigger.displayName = "DropdownMenuTrigger";
const DropdownMenuGroup = Menu.Group;
const DropdownMenuPortal = Menu.Portal;
function DropdownMenuSub({ children, onOpenChange, ...props }: Menu.SubmenuRoot.Props) {
  const events = React.useRef<PopupEvents>({});
  const itemCancellation = React.useRef(false);
  return <MenuEvents.Provider value={events}><ItemCancellation.Provider value={itemCancellation}><Menu.SubmenuRoot {...props} onOpenChange={(open, details) => {
    if (!open && details.reason === "item-press" && itemCancellation.current) { itemCancellation.current = false; details.cancel(); return; }
    if (!open && dismissCancelled(events.current, details)) return;
    onOpenChange?.(open, details);
  }}>{children}</Menu.SubmenuRoot></ItemCancellation.Provider></MenuEvents.Provider>;
}
const DropdownMenuRadioGroup = Menu.RadioGroup;

const rowClass = `relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none transition-colors data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&>svg]:size-4 [&>svg]:shrink-0 ${FOCUS_RING_INSET}`;
const DropdownMenuSubTrigger = React.forwardRef<HTMLElement, Menu.SubmenuTrigger.Props & { inset?: boolean }>(({ className, inset, children, ...props }, ref) => <Menu.SubmenuTrigger ref={ref} className={cn(rowClass, inset && "pl-8", className)} {...props}>{children}<ChevronRight className="ml-auto" /></Menu.SubmenuTrigger>);
type ContentProps = Menu.Popup.Props & Omit<PopupEvents, "onOpenAutoFocus"> & Pick<Menu.Positioner.Props, "side" | "align" | "sideOffset" | "alignOffset" | "collisionPadding" | "anchor"> & Pick<Menu.Portal.Props, "container">;
const DropdownMenuContent = React.forwardRef<HTMLDivElement, ContentProps>(({
  className, sideOffset = 4, side = "bottom", align = "center", alignOffset, collisionPadding = 8, anchor, container,
  onCloseAutoFocus, onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown,
  finalFocus, ...props
}, ref) => {
  usePopupRegistration(MenuEvents, { onPointerDownOutside, onFocusOutside, onInteractOutside, onEscapeKeyDown });
  return <Menu.Portal container={container}><Menu.Positioner className="z-50" anchor={anchor} side={side} align={align} sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding}>
    <Menu.Popup ref={ref} finalFocus={finalFocus ?? (onCloseAutoFocus ? (() => { const event = popupEvent(document.activeElement); onCloseAutoFocus?.(event); return !event.defaultPrevented; }) : undefined)}
      className={cn("surface-pop max-h-[var(--available-height)] min-w-[8rem] overflow-y-auto overflow-x-hidden rounded-md bg-popover p-1 text-popover-foreground shadow-md outline-none origin-[var(--transform-origin)]", className)} {...props} />
  </Menu.Positioner></Menu.Portal>;
});
DropdownMenuContent.displayName = "DropdownMenuContent";
const DropdownMenuSubContent = DropdownMenuContent;

type ItemProps = Menu.Item.Props & { inset?: boolean; asChild?: boolean; onSelect?: (event: React.MouseEvent<HTMLElement>) => void; textValue?: string };
const DropdownMenuItem = React.forwardRef<HTMLElement, ItemProps>(({ className, inset, asChild, children, onSelect, onClick, textValue, ...props }, ref) => <Menu.Item ref={ref} render={childRender(asChild, children)} label={textValue} className={cn(rowClass, inset && "pl-8", className)} onClick={(event) => {
  onClick?.(event);
  if (!event.defaultPrevented) onSelect?.(event);
  if (event.defaultPrevented) event.preventBaseUIHandler();
}} {...props}>{asChild ? undefined : children}</Menu.Item>);
DropdownMenuItem.displayName = "DropdownMenuItem";
type CheckboxProps = Omit<Menu.CheckboxItem.Props, "checked"> & { checked?: boolean | "indeterminate"; onSelect?: (event: React.MouseEvent<HTMLElement>) => void };
const DropdownMenuCheckboxItem = React.forwardRef<HTMLElement, CheckboxProps>(({ className, children, checked, onSelect, onClick, closeOnClick = true, ...props }, ref) => {
  const cancellation = React.useContext(ItemCancellation);
  return <Menu.CheckboxItem ref={ref} {...(checked === undefined ? {} : { checked: checked !== false })} {...(checked === "indeterminate" ? { "aria-checked": "mixed" as const } : {})} closeOnClick={closeOnClick} onClick={(event) => {
    onClick?.(event);
    if (!event.defaultPrevented) onSelect?.(event);
    cancellation.current = closeOnClick && event.defaultPrevented;
  }} className={cn(rowClass, "pl-8", className)} {...props}><span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center"><Menu.CheckboxItemIndicator><Check className="h-4 w-4" /></Menu.CheckboxItemIndicator></span>{children}</Menu.CheckboxItem>;
});
const DropdownMenuRadioItem = React.forwardRef<HTMLElement, Menu.RadioItem.Props & { onSelect?: (event: React.MouseEvent<HTMLElement>) => void; indicator?: "check-end" }>(({ className, children, onSelect, onClick, closeOnClick = true, indicator, ...props }, ref) => {
  const cancellation = React.useContext(ItemCancellation);
  return <Menu.RadioItem ref={ref} closeOnClick={closeOnClick} onClick={(event) => {
    onClick?.(event);
    if (!event.defaultPrevented) onSelect?.(event);
    cancellation.current = closeOnClick && event.defaultPrevented;
  }} className={cn(rowClass, indicator === "check-end" ? "pr-8" : "pl-8", className)} {...props}><span aria-hidden className={cn("absolute flex h-3.5 w-3.5 items-center justify-center", indicator === "check-end" ? "right-2" : "left-2")}><Menu.RadioItemIndicator>{indicator === "check-end" ? <Check className="size-4" /> : <Circle className="h-2 w-2 fill-current" />}</Menu.RadioItemIndicator></span>{children}</Menu.RadioItem>;
});
const DropdownMenuLabel = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement> & { inset?: boolean }>(({ className, inset, ...props }, ref) => <div ref={ref} className={cn(`px-2 py-1.5 ${EYEBROW}`, inset && "pl-8", className)} {...props} />);
const DropdownMenuSeparator = React.forwardRef<HTMLDivElement, Separator.Props>(({ className, ...props }, ref) => <Separator ref={ref} className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />);
const DropdownMenuShortcut = ({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) => <span className={cn("ml-auto text-xs tracking-widest opacity-60", className)} {...props} />;
export { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuCheckboxItem, DropdownMenuRadioItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuGroup, DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuRadioGroup };
