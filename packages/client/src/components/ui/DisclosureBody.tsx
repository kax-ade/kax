import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Animate the body, but keep closed transcript content out of the DOM. */
export function DisclosureBody({ open, children, className }: {
  open: boolean;
  children: ReactNode;
  className?: string;
}) {
  const [present, setPresent] = useState(open);
  const wasOpen = useRef(open);
  const host = useRef<HTMLDivElement>(null);
  const animation = useRef<Animation | undefined>(undefined);

  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    const node = host.current;
    if (open) setPresent(true);
    const from = animation.current ? node?.getBoundingClientRect().height : open ? 0 : node?.getBoundingClientRect().height;
    animation.current?.cancel();
    animation.current = undefined;
    if (!node || !node.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches || from === undefined) {
      if (!open) setPresent(false);
      return;
    }
    const to = open ? node.getBoundingClientRect().height : 0;
    if (from === to) {
      if (!open) setPresent(false);
      return;
    }
    const next = node.animate(
      [{ height: `${from}px`, overflow: "clip" }, { height: `${to}px`, overflow: "clip" }],
      { duration: 160, easing: "ease-out" },
    );
    animation.current = next;
    next.onfinish = () => {
      if (animation.current !== next) return;
      animation.current = undefined;
      next.cancel();
      if (!open) setPresent(false);
    };
  }, [open]);

  if (!open && !present) return null;
  return <div data-disclosure-body ref={host} className={className ?? "flow-root min-w-0"} inert={!open}>{children}</div>;
}
