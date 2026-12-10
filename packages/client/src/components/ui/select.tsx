import * as React from "react";
import { Select as SelectPrimitive } from "@base-ui/react/select";
import { cva, type VariantProps } from "class-variance-authority";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";
import { FOCUS_RING_FIELD_ALWAYS, FOCUS_RING_INSET } from "./focus.js";
import { EYEBROW } from "./typography.js";
import { useMergedRefs } from "./render.js";

type SelectSide = "top" | "bottom";
const SelectSideContext = React.createContext({ side: "bottom" as SelectSide, preferred: "bottom" as SelectSide, report: (_side: SelectSide) => {} });

type SelectProps = Omit<SelectPrimitive.Root.Props<string>, "onValueChange"> & { dropUp?: boolean; onValueChange?: (value: string) => void };
function Select({ dropUp = false, children, onValueChange, items, ...props }: SelectProps) {
  const preferred: SelectSide = dropUp ? "top" : "bottom";
  const [placed, setPlaced] = React.useState<{ under: SelectSide; side: SelectSide }>();
  const report = React.useCallback((side: SelectSide) => setPlaced({ under: preferred, side }), [preferred]);
  const state = React.useMemo(() => ({ side: placed?.under === preferred ? placed.side : preferred, preferred, report }), [placed, preferred, report]);
  // Supply labels before the popup mounts, including items nested inside groups or fragments.
  const labels: Record<string, React.ReactNode> = {};
  function collect(nodes: React.ReactNode) {
    React.Children.forEach(nodes, (node) => {
      if (!React.isValidElement<{ value?: string; children?: React.ReactNode }>(node)) return;
      if (node.type === SelectItem && node.props.value !== undefined) labels[node.props.value] = node.props.children;
      else collect(node.props.children);
    });
  }
  collect(children);
  return <SelectSideContext.Provider value={state}><SelectPrimitive.Root {...props} items={items ?? labels} onValueChange={(value, details) => {
    // A removed option must not silently change a controlled machine, model or provider choice.
    if (props.value !== undefined && details.reason === "none") { details.cancel(); return; }
    if (value !== null) onValueChange?.(value);
  }}>{children}</SelectPrimitive.Root></SelectSideContext.Provider>;
}
const SelectGroup = SelectPrimitive.Group;
const SelectValue = SelectPrimitive.Value;
const NOTHING_ITEM = "none";
function itemForValue(value: string) { return `id:${value}`; }
function valueForItem(item: string) { return item === NOTHING_ITEM ? "" : item.startsWith("id:") ? item.slice(3) : item; }

const selectTriggerVariants = cva(
  `flex w-full items-center justify-between whitespace-nowrap rounded-sm border border-input bg-background transition-colors hover:bg-row-hover hover:text-foreground active:bg-row-selected data-[placeholder]:text-muted-foreground ${FOCUS_RING_FIELD_ALWAYS} disabled:cursor-not-allowed disabled:opacity-50 [&>span]:line-clamp-1`,
  { variants: { size: { default: "h-8 px-2 py-1 text-sm", sm: "h-8 w-auto gap-1.5 px-2 text-xs", xs: "h-7 w-auto gap-1.5 px-2 text-xs" } }, defaultVariants: { size: "default" } },
);
const SelectTrigger = React.forwardRef<HTMLButtonElement, SelectPrimitive.Trigger.Props & VariantProps<typeof selectTriggerVariants> & { hideChevron?: boolean }>(({ className, children, size, hideChevron, ...props }, ref) => {
  const { side } = React.useContext(SelectSideContext);
  const Chevron = side === "top" ? ChevronUp : ChevronDown;
  return <SelectPrimitive.Trigger ref={ref} className={cn(selectTriggerVariants({ size }), className)} {...props}>{children}{hideChevron ? null : <SelectPrimitive.Icon><Chevron className={cn("shrink-0 opacity-50", size === "sm" || size === "xs" ? "h-3.5 w-3.5" : "h-4 w-4")} /></SelectPrimitive.Icon>}</SelectPrimitive.Trigger>;
});
SelectTrigger.displayName = "SelectTrigger";

const SelectScrollUpButton = React.forwardRef<HTMLDivElement, SelectPrimitive.ScrollUpArrow.Props>(({ className, ...props }, ref) => <SelectPrimitive.ScrollUpArrow ref={ref} className={cn("flex cursor-default items-center justify-center py-1", className)} {...props}><ChevronUp className="h-4 w-4" /></SelectPrimitive.ScrollUpArrow>);
const SelectScrollDownButton = React.forwardRef<HTMLDivElement, SelectPrimitive.ScrollDownArrow.Props>(({ className, ...props }, ref) => <SelectPrimitive.ScrollDownArrow ref={ref} className={cn("flex cursor-default items-center justify-center py-1", className)} {...props}><ChevronDown className="h-4 w-4" /></SelectPrimitive.ScrollDownArrow>);
type SelectContentProps = SelectPrimitive.Popup.Props & Pick<SelectPrimitive.Positioner.Props, "side" | "align" | "sideOffset" | "alignOffset" | "collisionPadding"> & { position?: "popper" | "item-aligned" };
const SelectContent = React.forwardRef<HTMLDivElement, SelectContentProps>(({ className, children, position = "popper", side, align = "start", sideOffset = 4, alignOffset, collisionPadding = 8, ...props }, ref) => {
  const { preferred, report } = React.useContext(SelectSideContext);
  const attach = React.useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const read = () => { const placed = element.getAttribute("data-side"); if (placed === "top" || placed === "bottom") report(placed); };
    read();
    const watch = new MutationObserver(read);
    watch.observe(element, { attributes: true, attributeFilter: ["data-side"] });
    // The last input, for `SelectItem`'s ring: the row the pointer moves over is highlighted by its fill, and the ring
    // returns with the first key. On the popup rather than in state so a pointer move costs no render.
    const markPointer = () => element.setAttribute("data-input", "pointer");
    const markKeyboard = () => element.setAttribute("data-input", "keyboard");
    element.addEventListener("pointermove", markPointer);
    element.addEventListener("keydown", markKeyboard, true);
    return () => {
      watch.disconnect();
      element.removeEventListener("pointermove", markPointer);
      element.removeEventListener("keydown", markKeyboard, true);
    };
  }, [report]);
  const mergedRef = useMergedRefs(attach, ref);
  return <SelectPrimitive.Portal><SelectPrimitive.Positioner className="z-50" side={side ?? preferred} align={align} sideOffset={sideOffset} alignOffset={alignOffset} collisionPadding={collisionPadding} alignItemWithTrigger={position === "item-aligned"}>
    <SelectPrimitive.Popup ref={mergedRef} className={cn("surface-pop relative max-h-[var(--available-height)] max-w-[min(var(--available-width),calc(100vw-1rem))] min-w-[max(8rem,var(--anchor-width))] overflow-hidden rounded-md bg-popover text-popover-foreground shadow-md outline-none origin-[var(--transform-origin)]", className)} {...props}>
      <SelectScrollUpButton /><SelectPrimitive.List data-slot="select-list" className="max-h-[var(--available-height)] overflow-y-auto overflow-x-hidden p-1">{children}</SelectPrimitive.List><SelectScrollDownButton />
    </SelectPrimitive.Popup>
  </SelectPrimitive.Positioner></SelectPrimitive.Portal>;
});
SelectContent.displayName = "SelectContent";
const SelectLabel = React.forwardRef<HTMLDivElement, SelectPrimitive.GroupLabel.Props>(({ className, ...props }, ref) => <SelectPrimitive.GroupLabel ref={ref} className={cn(`px-2 py-1.5 ${EYEBROW}`, className)} {...props} />);
// Passing `aside` — even `null` — makes a two-line row: the label and the aside share the first line, the aside
// right-aligned (a model's id beside its name) and giving way first, then the `description`. Both are announced as
// the option's description. The label truncates rather than wraps there, so the row cannot grow past two lines.
// Base UI focuses the row under the pointer, and that focus counts as `:focus-visible` even after a click, so the
// ring is dropped while the pointer was the last input (`SelectContent`'s `data-input`): the fill already says where
// the pointer is, and the ring is the keyboard's — including on the row the pointer happens to rest on.
const SelectItem = React.forwardRef<HTMLDivElement, SelectPrimitive.Item.Props & { description?: React.ReactNode; aside?: React.ReactNode; textValue?: string }>(({ className, children, description, aside, textValue, ...props }, ref) => {
  const labelId = React.useId();
  const asideId = React.useId();
  const descriptionId = React.useId();
  const twoLine = aside !== undefined;
  const describedBy = twoLine ? [aside === null ? undefined : asideId, description === undefined ? undefined : descriptionId].filter(Boolean).join(" ") : "";
  return <SelectPrimitive.Item ref={ref} label={textValue} aria-labelledby={labelId} {...(describedBy === "" ? {} : { "aria-describedby": describedBy })} className={cn(`group relative flex w-full cursor-default select-none items-center rounded-sm border-b border-divider py-2 pl-2 pr-8 text-sm outline-none transition-colors last:border-b-0 data-[selected]:bg-accent/50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 ${FOCUS_RING_INSET}`, className)} {...props}>
  <span className="absolute right-2 flex h-3.5 w-3.5 items-center justify-center"><SelectPrimitive.ItemIndicator><Check className="h-4 w-4" /></SelectPrimitive.ItemIndicator></span>
  {twoLine
    ? <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2"><SelectPrimitive.ItemText id={labelId} className="min-w-0 truncate">{children}</SelectPrimitive.ItemText>{aside === null ? null : <span id={asideId} className="ml-auto min-w-0 shrink-[4] truncate">{aside}</span>}</span>
        {description === undefined ? null : <span id={descriptionId} className="min-w-0">{description}</span>}
      </span>
    : <span className="flex min-w-0 flex-col [overflow-wrap:anywhere]"><SelectPrimitive.ItemText id={labelId}>{children}</SelectPrimitive.ItemText>{description}</span>}
</SelectPrimitive.Item>;
});
SelectItem.displayName = "SelectItem";
const SelectSeparator = React.forwardRef<HTMLDivElement, SelectPrimitive.Separator.Props>(({ className, ...props }, ref) => <SelectPrimitive.Separator ref={ref} className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />);
export { Select, SelectGroup, SelectValue, SelectTrigger, SelectContent, SelectLabel, SelectItem, SelectSeparator, SelectScrollUpButton, SelectScrollDownButton, selectTriggerVariants, NOTHING_ITEM, itemForValue, valueForItem };
