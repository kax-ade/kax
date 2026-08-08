import { useEffect, useRef } from "react";
import { isWorkbenchStarted } from "../workbench/host.js";
import { cn } from "../lib/utils.js";

/** `sidebar` and `editor` are the only two parts we mount. See services.ts. */
export type WorkbenchPartName = "sidebar" | "editor";

/**
 * A React-positioned wrapper that VS Code fills.
 *
 * React renders the wrapper and **nothing inside it**; the effect appends a slot
 * element and hands that to `attachPart`. Because React never renders children
 * for this node, reconciliation cannot remove the part - the same property that
 * makes portal hosts safe, applied in reverse.
 *
 * The effect is StrictMode-safe: the cleanup detaches the part and removes the
 * slot, and a second mount attaches a fresh one. `attachWorkbenchPart` awaits
 * `workbenchReady()`, so an unmount that lands before the await resolves is
 * handled by the `cancelled` flag rather than by leaving a part attached to a
 * detached wrapper.
 */
export function WorkbenchPart({
  name,
  className,
  ariaLabel,
}: {
  name: WorkbenchPartName;
  className?: string;
  ariaLabel?: string;
}) {
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const element = wrapper.current;
    // No workbench (jsdom unit tests, the scenario index page): render the empty
    // box and stop. Importing services.js is what would drag the VS Code graph in.
    if (!element || !isWorkbenchStarted()) return;
    let cancelled = false;
    let slot: { dispose(): void } | undefined;
    import("../workbench/services.js")
      .then((module) => module.attachWorkbenchPart(name, element))
      .then((attached) => {
        if (cancelled) {
          attached.dispose();
          return;
        }
        slot = attached;
      })
      .catch(() => {
        // A part that fails to attach leaves an empty box rather than a blank
        // window; the layout assertions in e2e/workbench.spec.ts are what catch it.
      });
    return () => {
      cancelled = true;
      slot?.dispose();
    };
  }, [name]);

  return <div ref={wrapper} aria-label={ariaLabel} data-workbench-part={name} className={cn("cadre-part-host", className)} />;
}
