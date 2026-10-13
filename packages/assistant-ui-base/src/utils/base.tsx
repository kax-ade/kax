import * as React from "react";
import { useRender } from "@base-ui/react/use-render";

export function composeEventHandlers<E extends { defaultPrevented: boolean }>(
  first: ((event: E) => void) | undefined,
  second: ((event: E) => void) | undefined,
  { checkForDefaultPrevented = true } = {},
) {
  return (event: E) => { first?.(event); if (!checkForDefaultPrevented || !event.defaultPrevented) second?.(event); };
}
export function useCallbackRef<T extends (...args: never[]) => unknown>(callback: T | undefined) {
  const ref = React.useRef(callback);
  React.useLayoutEffect(() => { ref.current = callback; });
  return React.useCallback((...args: Parameters<T>) => ref.current?.(...args), []) as T;
}
export function useComposedRefs<T>(...refs: (React.Ref<T> | undefined)[]) {
  // Ref identity must follow the supplied refs, which are the dependencies themselves.
  return React.useMemo(() => (node: T | null) => {
    const cleanups = refs.map((ref) => {
      if (typeof ref === "function") return ref(node);
      if (ref) ref.current = node;
      return undefined;
    });
    return () => refs.forEach((ref, i) => {
      const cleanup = cleanups[i];
      if (typeof cleanup === "function") cleanup();
      else if (typeof ref === "function") ref(null);
      else if (ref) ref.current = null;
    });
  }, refs);
}
export function useEscapeKeydown(handler: (event: KeyboardEvent) => void, ownerDocument?: Document) {
  const callback = useCallbackRef(handler);
  React.useEffect(() => {
    const doc = ownerDocument ?? document;
    const listener = (event: KeyboardEvent) => { if (event.key === "Escape") callback(event); };
    doc.addEventListener("keydown", listener, true);
    return () => doc.removeEventListener("keydown", listener, true);
  }, [callback, ownerDocument]);
}
const Root = React.forwardRef<HTMLElement, React.HTMLAttributes<HTMLElement>>(({ children, ...props }, ref) => useRender({
  render: React.Children.only(children) as React.ReactElement,
  ref, props,
}));
Root.displayName = "Slot";
export const Slot = { Root };
