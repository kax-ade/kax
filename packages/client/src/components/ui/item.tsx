import type { ComponentProps } from "react";
import { Slot } from "./render.js";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_ROW } from "./focus.js";

// Adapted from shadcn/ui Item, using CADRE's spacing and accessible focus treatment.
const itemVariants = cva(
  `group/item flex flex-wrap items-center rounded-md border border-transparent text-sm transition-colors ${FOCUS_RING_ROW}`,
  {
    variants: {
      variant: { default: "bg-transparent", outline: "border-border", muted: "bg-muted/50" },
      size: { default: "gap-4 p-4", sm: "gap-2.5 px-4 py-3" },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

export function ItemGroup({ className, ...props }: ComponentProps<"div">) {
  return <div role="list" data-slot="item-group" className={cn("flex flex-col", className)} {...props} />;
}

export function Item({ className, variant, size, asChild = false, ...props }: ComponentProps<"div"> & VariantProps<typeof itemVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : "div";
  return <Comp data-slot="item" data-variant={variant ?? "default"} data-size={size ?? "default"} className={cn(itemVariants({ variant, size }), className)} {...props} />;
}

export function ItemContent({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="item-content" className={cn("flex min-w-0 flex-1 flex-col gap-1", className)} {...props} />;
}

export function ItemTitle({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="item-title" className={cn("flex items-center gap-2 font-medium", className)} {...props} />;
}

export function ItemDescription({ className, ...props }: ComponentProps<"p">) {
  return <p data-slot="item-description" className={cn("line-clamp-2 text-xs text-muted-foreground", className)} {...props} />;
}

export function ItemActions({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="item-actions" className={cn("flex shrink-0 items-center gap-2", className)} {...props} />;
}
