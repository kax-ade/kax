import * as React from "react";
import { useRender } from "@base-ui/react/use-render";

/** Preserve React 19 callback cleanup while combining a local ref with a caller's ref. */
export function useMergedRefs<T>(first: React.Ref<T> | undefined, second: React.Ref<T> | undefined) {
  return React.useMemo(() => (node: T | null) => {
    const refs = [first, second];
    const cleanups = refs.map((ref) => {
      if (typeof ref === "function") return ref(node);
      if (ref) ref.current = node;
      return undefined;
    });
    return () => refs.forEach((ref, index) => {
      const cleanup = cleanups[index];
      if (typeof cleanup === "function") cleanup();
      else if (typeof ref === "function") ref(null);
      else if (ref) ref.current = null;
    });
  }, [first, second]);
}

/** Bridge existing composition calls to Base UI's render API. */
export function childRender(asChild: boolean | undefined, children: React.ReactNode) {
  if (!asChild) return undefined;
  return React.Children.only(children) as React.ReactElement;
}

export const Slot = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement>>(
  ({ children, ...props }, ref) => useRender({
    render: childRender(true, children),
    ref,
    props,
  }),
);
Slot.displayName = "Slot";
