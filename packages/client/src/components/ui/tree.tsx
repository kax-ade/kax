// Adapted from REUI's base-nova Tree (MIT, Copyright 2025 Keenthemes Inc).
// https://reui.io/r/base-nova/tree.json
import * as React from "react";
import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ItemInstance, TreeInstance } from "@headless-tree/core";
import { ChevronRight, LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";

const TreeContext = React.createContext({ indent: 16 });

function Tree<T>({ tree, indent = 16, className, children, ...props }: React.HTMLAttributes<HTMLDivElement> & {
  tree: TreeInstance<T>;
  indent?: number;
}) {
  return <TreeContext.Provider value={{ indent }}>
    <div {...tree.getContainerProps(props["aria-label"])} {...props} data-slot="tree"
      className={cn("flex min-w-0 flex-col", className)}>{children}</div>
  </TreeContext.Provider>;
}

function TreeItem<T>({ item, className, render, children, ...props }: useRender.ComponentProps<"button"> & { item: ItemInstance<T> }) {
  const { indent } = React.useContext(TreeContext);
  const defaultProps = {
      type: "button" as const,
      "data-slot": "tree-item",
      "data-folder": item.isFolder(),
      "data-focus": item.isFocused(),
      "data-loading": item.isLoading(),
      className: cn("cadre-tree-item flex h-[26px] min-w-0 shrink-0 items-center text-left text-sm outline-none select-none", className),
      style: { paddingInlineStart: 6 + Math.max(0, item.getItemMeta().level) * indent },
  };
  return useRender({
    defaultTagName: "button",
    render,
    props: mergeProps<"button">(defaultProps, { ...item.getProps(), ...props, children }),
  });
}

function TreeItemLabel<T>({ item, className, children, ...props }: React.HTMLAttributes<HTMLSpanElement> & { item: ItemInstance<T> }) {
  return <span data-slot="tree-item-label" className={cn("flex min-w-0 flex-1 items-center gap-1.5 pr-2", className)} {...props}>
    <span data-tree-toggle={item.isFolder() ? "" : undefined} aria-hidden="true"
      className="flex h-[26px] w-4 shrink-0 items-center justify-center text-muted-foreground">
      {item.isLoading() ? <LoaderCircle className="pointer-events-none size-3 animate-spin" />
        : item.isFolder() ? <ChevronRight className={cn("pointer-events-none size-3.5", item.isExpanded() && "rotate-90")} /> : null}
    </span>
    {children}
  </span>;
}

export { Tree, TreeItem, TreeItemLabel };
