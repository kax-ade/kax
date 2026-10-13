// Adapted from ReUI's Base UI stepper: https://reui.io/r/base-nova/stepper.json
import * as React from "react";
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING } from "./focus.js";

type StepperState = { value: number; onValueChange: (value: number) => void; id: string };
const StepperContext = React.createContext<StepperState | null>(null);
const ItemContext = React.createContext({ step: 1, disabled: false, completed: false });

function Stepper({ value, onValueChange, className, children, ...props }: React.ComponentProps<"div"> & { value: number; onValueChange: (value: number) => void }) {
  const id = React.useId();
  return <StepperContext.Provider value={{ value, onValueChange, id }}><div data-slot="stepper" className={cn("min-w-0", className)} {...props}>{children}</div></StepperContext.Provider>;
}
function StepperNav({ className, ...props }: React.ComponentProps<"nav">) {
  return <nav data-slot="stepper-nav" className={cn("flex min-w-0 gap-1", className)} {...props} />;
}
function StepperItem({ step, completed = false, disabled = false, className, children, ...props }: React.ComponentProps<"div"> & { step: number; completed?: boolean; disabled?: boolean }) {
  const context = React.useContext(StepperContext)!;
  return <ItemContext.Provider value={{ step, completed, disabled }}><div data-slot="stepper-item" data-state={step === context.value ? "active" : completed ? "completed" : "inactive"} className={cn("flex min-w-max flex-1", className)} {...props}>{children}</div></ItemContext.Provider>;
}
const StepperTrigger = React.forwardRef<HTMLButtonElement, useRender.ComponentProps<"button">>(({ render, className, ...props }, ref) => {
  const { value, onValueChange, id } = React.useContext(StepperContext)!;
  const { step, disabled } = React.useContext(ItemContext);
  return useRender({ defaultTagName: "button", render, ref, props: { "data-slot": "stepper-trigger", ...mergeProps<"button">({
    type: "button", id: `${id}-step-${step}`, "aria-current": value === step ? "step" : undefined,
    disabled, className: cn("inline-flex h-8 w-full items-center justify-center gap-2 rounded-md px-3 text-xs font-medium", FOCUS_RING, value === step ? "bg-secondary text-secondary-foreground" : "hover:bg-accent hover:text-accent-foreground", className),
    onClick: () => onValueChange(step),
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      const nav = event.currentTarget.closest("[data-slot=stepper-nav]");
      const buttons = Array.from(nav?.querySelectorAll<HTMLButtonElement>("[data-slot=stepper-trigger]:not(:disabled)") ?? []);
      if (!buttons.length) return;
      event.preventDefault();
      const index = buttons.indexOf(event.currentTarget);
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    },
  }, props) } });
});
StepperTrigger.displayName = "StepperTrigger";
export { Stepper, StepperNav, StepperItem, StepperTrigger };
