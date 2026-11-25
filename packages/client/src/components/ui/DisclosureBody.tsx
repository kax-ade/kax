import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Animate the body, but keep closed transcript content out of the DOM. */
export function DisclosureBody({ open, children, className, id, as: Body = "div", animateResize = false }: {
  open: boolean;
  children: ReactNode;
  className?: string;
  id?: string;
  as?: "div" | "ul";
  /** Animate pagination in a list whose already-visible rows must retain their DOM identity. */
  animateResize?: boolean;
}) {
  const [present, setPresent] = useState(open);
  const wasOpen = useRef(open);
  const host = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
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

  useLayoutEffect(() => {
    const node = host.current;
    const inner = content.current;
    if (!open || !animateResize || !node?.animate || !inner || typeof ResizeObserver === "undefined") return;
    let last = inner.getBoundingClientRect().height;
    const observer = new ResizeObserver(() => {
      const end = inner.getBoundingClientRect().height;
      if (end === last) return;
      const start = animation.current ? node.getBoundingClientRect().height : last;
      last = end;
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      animation.current?.cancel();
      const next = node.animate(
        [{ height: `${start}px`, overflow: "clip" }, { height: `${end}px`, overflow: "clip" }],
        { duration: 160, easing: "ease-out" },
      );
      animation.current = next;
      next.onfinish = () => { if (animation.current === next) animation.current = undefined; };
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [open, animateResize]);

  useLayoutEffect(() => () => { animation.current?.cancel(); animation.current = undefined; }, []);

  if (!open && !present) return null;
  return <Body data-disclosure-body ref={(node: HTMLElement | null) => { host.current = node; }} id={id} className={className ?? "flow-root min-w-0"} inert={!open} aria-hidden={open ? undefined : true}>
    {animateResize && Body === "div" ? <div ref={content} className="flow-root">{children}</div> : children}
  </Body>;
}
